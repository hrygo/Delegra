import { describe, expect, it, vi } from "vitest";
import { createEmployeeExpertsService, type EmployeeCredentialContext } from "../services/employee-experts.js";
import { createInMemoryEmployeeExpertsStore } from "../services/employee-experts-store.js";
import { createEmployeeExpertDispatchWorker } from "../services/employee-expert-dispatch-worker.js";
import {
  createEmployeeExpertRunnerBridge,
  createPgEmployeeExpertRunnerBridge,
  type PrivateHeartbeatRunLaunchInput,
} from "../services/employee-expert-runner-bridge.js";
import { DELEGRA_READONLY_REFS_DIR } from "../services/employee-expert-context-assembler.js";
import { deriveExpertNativeIssueUuidV5, createEmployeeExpertIsolationBinding } from "../services/employee-expert-isolation.js";
import {
  filterPrivateEmployeeExpertRunsFromRecords,
  isPrivateEmployeeExpertEventVisibleToActor,
  type PrivateEmployeeExpertTaskDescriptor,
} from "../services/employee-expert-acl.js";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const EXPERT_ID = "22222222-2222-4222-8222-222222222222";
const DELEGATION_SCOPE = `org:${ORG_ID}`;
const FIXED_NOW = () => Date.parse("2026-11-28T08:05:00Z");

const OWNER_CRED: EmployeeCredentialContext = {
  orgId: ORG_ID,
  instanceId: "inst-1",
  issuer: "https://iam.example.com",
  subject: "emp-alice",
  verifiedAt: "2026-11-28T08:00:00Z",
  validUntil: "2026-11-28T09:00:00Z",
  activeOrgIds: [ORG_ID],
};

describe("Stage B3-3: end-to-end employee expert runner bridge + ACL isolation", () => {
  it("reconciles a succeeded heartbeat with pending questions as waiting_user", async () => {
    const store = createInMemoryEmployeeExpertsStore();
    const service = createEmployeeExpertsService({
      store,
      verifyCredential: (token) => (token === "tok_alice" ? OWNER_CRED : null),
      isIsolationVerified: () => true,
      now: FIXED_NOW,
      listOrgExperts: async () => ({
        catalogVersion: "cv_1",
        completeness: "complete",
        items: [{
          expertId: EXPERT_ID,
          displayName: "K8s Architect",
          disambiguation: null,
          summary: { disclosureState: "available", responsibility: null, capabilities: [], toolScope: [], updatedAt: null },
          access: { readable: true, callableInOrg: true, callableReason: "granted", authContinuityDigest: "sha256:abc" },
          availability: { acceptingTasks: "accepting", reason: null },
        }],
      }),
      checkSessionScope: async ({ expertIds }) => ({
        scopeVerified: true,
        results: expertIds.map((expertId) => ({
          expertId,
          callableInScope: true,
          callableReason: "granted",
          acceptingTasks: "accepting",
          authContinuityDigest: "sha256:abc",
        })),
      }),
    });
    const created = await service.createTask({
      bearerToken: "tok_alice",
      orgId: ORG_ID,
      expertId: EXPERT_ID,
      delegationScope: DELEGATION_SCOPE,
      requestId: "req-reconcile-pending-question",
      taskText: "Inspect the cluster topology.",
      payloadDigest: "sha256:reconcile-pending-question",
    });
    const claim = await store.claimNextDispatchIntents({ workerId: "worker-reconcile", now: FIXED_NOW });
    expect(claim.claimed).toHaveLength(1);
    const taskId = created.body.taskId;
    const runId = "run_reconcile_pending_question";
    expect(await store.markDispatchIntentDispatched({
      taskId,
      runGeneration: 1,
      kind: "initial",
      workerId: "worker-reconcile",
      runId,
      now: FIXED_NOW,
    })).toBe(true);

    const revokeGatewayRun = vi.fn();
    const findTaskById = store.findTaskById;
    store.findTaskById = async (id) => {
      if (id === "task_reconcile_failure") throw new Error("One task could not be loaded");
      return findTaskById(id);
    };
    expect((await store.findTaskById(taskId))?.status).toBe("queued");
    let ready = false;
    let queryNumber = 0;
    const db = {
      select: () => {
        const query = queryNumber++;
        return {
          from: () => ({
            innerJoin: () => ({
              where: async () => [{ taskId: "task_reconcile_failure", runId: "run_failed_lookup" }, {
                taskId,
                companyId: ORG_ID,
                issueId: "native_issue_1",
                runId,
                runGeneration: 1,
                runStatus: "succeeded",
                finishedAt: new Date(),
                resultJson: ready ? { nativeResult: { summary: "Topology collected." } } : null,
                error: null,
              }],
            }),
            where: async () => ready && query === 3 ? [{
              id: "interaction_1",
              title: "Deployment preference",
              summary: null,
              payload: { questions: [{ id: "q1", prompt: "Which region?" }] },
            }] : [],
          }),
        };
      },
    } as never;
    const bridge = createEmployeeExpertRunnerBridge({
      db,
      store,
      loadExpertProfile: async () => null,
      loadTaskSessionParams: async () => null,
      ensurePrivateNativeIssue: async () => undefined,
      launchPrivateHeartbeatRun: async () => ({ runId }),
      cancelHeartbeatRun: async () => undefined,
      revokeGatewayRun,
      now: FIXED_NOW,
    });

    await bridge.reconcileTerminalRuns();
    expect(revokeGatewayRun).not.toHaveBeenCalled();
    expect((await store.findTaskById(taskId))?.result).toBeNull();
    ready = true;
    await bridge.reconcileTerminalRuns();
    expect(revokeGatewayRun).toHaveBeenCalledExactlyOnceWith(runId, "expired");

    const reconciled = await store.findTaskById(taskId);
    expect(reconciled).toMatchObject({
      status: "waiting_user",
      result: {
        summary: "Topology collected.",
        waitingForUser: [{
          interactionId: "interaction_1",
          title: "Deployment preference",
          questions: [{ id: "q1", prompt: "Which region?" }],
        }],
      },
    });
  });

  it("runs full lifecycle: cold_start (with /run/delegra-refs/) -> waiting_user -> followup hot_resume -> session-loss cold_rebuild -> attributed completed envelope + 4-role ACL", async () => {
    const store = createInMemoryEmployeeExpertsStore();
    const launchedRuns: Array<{ runId: string; input: PrivateHeartbeatRunLaunchInput }> = [];
    const cancelledRuns: Array<{ runId: string; reason: string }> = [];
    const revokedGatewayRuns: Array<{ runId: string; reason: string }> = [];
    let sessionParams: Record<string, unknown> | null = null;
    let runCounter = 0;

    const largeDocContent = "K8s WarmPool Benchmark Line.\n".repeat(250); // > 4 KiB
    const service = createEmployeeExpertsService({
      store,
      verifyCredential: (tok) => (tok === "tok_alice" ? OWNER_CRED : null),
      isIsolationVerified: () => true,
      now: FIXED_NOW,
      authorizeReuseRef: (refId) => ({
        allowed: true,
        sourceAttribution: `kb:${refId}`,
        contentSnapshot: refId === "ref-large-spec" ? largeDocContent : "Small inline note",
      }),
      listOrgExperts: async () => ({
        catalogVersion: "cv_1",
        completeness: "complete",
        items: [
          {
            expertId: EXPERT_ID,
            displayName: "K8s Architect",
            disambiguation: null,
            summary: {
              disclosureState: "available",
              responsibility: "Kubernetes scheduling",
              capabilities: ["k8s", "kata"],
              toolScope: ["read_file"],
              updatedAt: "2026-11-28T00:00:00Z",
            },
            access: {
              readable: true,
              callableInOrg: true,
              callableReason: "granted",
              authContinuityDigest: "sha256:abc",
            },
            availability: { acceptingTasks: "accepting", reason: null },
          },
        ],
      }),
      checkSessionScope: async ({ expertIds }) => ({
        scopeVerified: true,
        results: expertIds.map((id) => ({
          expertId: id,
          callableInScope: true,
          callableReason: "granted",
          acceptingTasks: "accepting",
          authContinuityDigest: "sha256:abc",
        })),
      }),
    });

    const bridge = createEmployeeExpertRunnerBridge({
      store,
      now: FIXED_NOW,
      loadExpertProfile: async ({ orgId, expertId, delegationScope }) => ({
        adapterType: "paperclip_runner",
        harnessSupportsResume: true,
        profile: {
          orgId,
          expertId,
          expertName: "K8s Architect",
          persona: "You are a Kubernetes scheduling specialist.",
          capabilities: ["k8s", "kata"],
          delegationScope,
        },
      }),
      loadTaskSessionParams: async () => sessionParams,
      ensurePrivateNativeIssue: async () => undefined,
      launchPrivateHeartbeatRun: async (input) => {
        runCounter += 1;
        const runId = `run_${runCounter}`;
        launchedRuns.push({ runId, input });
        return { runId };
      },
      cancelHeartbeatRun: (runId, reason) => {
        cancelledRuns.push({ runId, reason });
      },
      revokeGatewayRun: (runId, reason) => {
        revokedGatewayRuns.push({ runId, reason });
      },
    });

    const worker = createEmployeeExpertDispatchWorker({
      store,
      now: FIXED_NOW,
      isIsolationVerified: () => true,
      dispatchRun: bridge.dispatchRun,
      onCancelRun: bridge.onCancelRun,
    });

    // 1. Initial task creation with both small & large (> 4 KiB) reuseRefs -> cold_start.
    const created = await service.createTask({
      bearerToken: "tok_alice",
      orgId: ORG_ID,
      expertId: EXPERT_ID,
      delegationScope: DELEGATION_SCOPE,
      requestId: "req-e2e-1",
      taskText: "Evaluate warm-pool latency and Kata-FC overhead.",
      payloadDigest: "sha256:e2e-1",
      reuseRefs: ["ref-small", "ref-large-spec"],
    });
    const taskId = created.body.taskId;
    const poll1 = await worker.pollOnce();
    expect(poll1.dispatched).toBe(1);
    expect(launchedRuns).toHaveLength(1);

    const launch1 = launchedRuns[0]!;
    const expectedNativeIssueId = deriveExpertNativeIssueUuidV5(ORG_ID, taskId);
    expect(launch1.input.scopeKind).toBe("issue");
    expect(launch1.input.issueId).toBe(expectedNativeIssueId);
    expect(launch1.input.nativeIssueId).toBe(expectedNativeIssueId);
    expect(launch1.input.contextSnapshot.contextMode).toBe("cold_start");
    expect(launch1.input.contextSnapshot.shareAgentChatThread).toBe(false);
    expect(launch1.input.contextSnapshot.neverReturnToPool).toBe(true);
    expect(launch1.input.contextSnapshot.sandboxClaimName).toContain("-g1");
    expect(launch1.input.contextSnapshot.demotedToIndexRefs).toEqual(["ref-large-spec"]);
    const stagedFiles = launch1.input.contextSnapshot.stagedReadOnlyRefFiles as Array<{
      refId: string;
      readOnlyPath: string;
    }>;
    expect(stagedFiles).toHaveLength(1);
    expect(stagedFiles[0]!.readOnlyPath.startsWith(`${DELEGRA_READONLY_REFS_DIR}/`)).toBe(true);

    // Runner reaches waiting_user -> Layer 5 projection emits waitingUserNotice.
    const waitingTask = await bridge.handleRunTerminalOutcome({
      taskId,
      runId: launch1.runId,
      runGeneration: 1,
      intentKind: "initial",
      outcome: "waiting_user",
      result: { question: "Which cluster tier should we target?" },
    });
    const waitingEnvelope = bridge.projectEnvelope(waitingTask);
    expect(waitingEnvelope.status).toBe("waiting_user");
    expect(waitingEnvelope.rawResultCollapsed).toBe(true);
    expect(waitingEnvelope.synthesizedByMainAssistant).toBe(false);
    expect(waitingEnvelope.waitingUserNotice).toContain("waiting for employee follow-up");

    // 2. Follow-up with live agent_task_sessions -> hot_resume skips L1/L2 & rotates sandboxClaimName (-g2).
    sessionParams = { sessionId: "native-sess-001", provider: "codex" };
    await service.createFollowup({
      bearerToken: "tok_alice",
      orgId: ORG_ID,
      taskId,
      requestId: "req-e2e-2",
      taskText: "Target the Medium ARM64 tenant tier.",
      payloadDigest: "sha256:e2e-2",
      reuseRefs: ["ref-small"],
    });
    const poll2 = await worker.pollOnce();
    expect(poll2.dispatched).toBe(1);
    expect(launchedRuns).toHaveLength(2);

    const launch2 = launchedRuns[1]!;
    expect(launch2.input.nativeIssueId).toBe(expectedNativeIssueId);
    expect(launch2.input.contextSnapshot.contextMode).toBe("hot_resume");
    expect(launch2.input.contextSnapshot.runGeneration).toBe(2);
    expect(launch2.input.contextSnapshot.sandboxClaimName).toContain("-g2");
    expect(launch2.input.contextSnapshot.resumeSessionParams).toEqual(sessionParams);
    expect(String(launch2.input.contextSnapshot.prompt)).not.toContain("[DELEGRA_EXPERT_STATIC_PREFIX]");

    // Stale generation 1 callback must be rejected by monotonic runGeneration fence.
    await expect(
      bridge.handleRunTerminalOutcome({
        taskId,
        runId: launch1.runId,
        runGeneration: 1,
        intentKind: "initial",
        outcome: "completed",
        result: { stale: true },
      }),
    ).rejects.toThrow(/Stale runGeneration/);

    // 3. Simulated session loss -> next follow-up falls back to deterministic cold_rebuild + fail-closed sources/artifacts.
    sessionParams = null;
    await service.createFollowup({
      bearerToken: "tok_alice",
      orgId: ORG_ID,
      taskId,
      requestId: "req-e2e-3",
      taskText: "Produce the final recommendation.",
      payloadDigest: "sha256:e2e-3",
    });
    const poll3 = await worker.pollOnce();
    expect(poll3.dispatched).toBe(1);
    const launch3 = launchedRuns[2]!;
    expect(launch3.input.contextSnapshot.contextMode).toBe("cold_rebuild");
    expect(launch3.input.contextSnapshot.runGeneration).toBe(3);
    expect(launch3.input.contextSnapshot.sandboxClaimName).toContain("-g3");
    expect(String(launch3.input.contextSnapshot.prompt)).toContain("[DELEGRA_EXPERT_STATIC_PREFIX]");
    expect(String(launch3.input.contextSnapshot.prompt)).toContain("<delegra_state>");

    const finalTask = await bridge.handleRunTerminalOutcome({
      taskId,
      runId: launch3.runId,
      runGeneration: 3,
      intentKind: "followup",
      outcome: "completed",
      result: { summary: "Use Medium ARM64 WarmPool + Kata-FC for C3/C4." },
      sources: [
        { label: "Authorized KB", url: "https://kb.internal/k8s", authorized: true },
        { label: "Unauthorized Secret Doc", url: "https://secret.internal/x", authorized: false },
      ],
      artifacts: [
        { id: "art-ok", label: "Benchmark CSV", authorized: true },
        { id: "art-denied", label: "Private Dump", authorized: false },
      ],
    });
    const finalEnvelope = bridge.projectEnvelope(finalTask);
    expect(finalEnvelope.status).toBe("completed");
    expect(finalEnvelope.sources).toEqual(["https://kb.internal/k8s"]);
    expect(finalEnvelope.artifacts).toEqual([{ id: "art-ok", label: "Benchmark CSV" }]);
    expect(finalEnvelope.waitingUserNotice).toBeNull();

    // 4. 4-role ACL negative check on the private run & WebSocket event.
    const privateRunRow = {
      id: launch3.runId,
      companyId: ORG_ID,
      contextSnapshot: launch3.input.contextSnapshot,
    };
    const taskDesc: PrivateEmployeeExpertTaskDescriptor = {
      taskId,
      orgId: ORG_ID,
      responsibleUserId: OWNER_CRED.subject,
      visibility: "private",
      originClient: "dsh",
      runId: launch3.runId,
    };
    const byRunId = new Map([[launch3.runId, taskDesc]]);

    // Owner allowed; authorized auditor allowed; same-org colleague & cross-org user see ZERO rows/events.
    expect(
      filterPrivateEmployeeExpertRunsFromRecords([privateRunRow], byRunId, {
        userId: "emp-alice",
        companyId: ORG_ID,
      }),
    ).toHaveLength(1);
    expect(
      filterPrivateEmployeeExpertRunsFromRecords([privateRunRow], byRunId, {
        userId: "auditor-1",
        companyId: ORG_ID,
        auditAuthorized: true,
      }),
    ).toHaveLength(1);
    expect(
      filterPrivateEmployeeExpertRunsFromRecords([privateRunRow], byRunId, {
        userId: "emp-bob-colleague",
        companyId: ORG_ID,
      }),
    ).toHaveLength(0);
    expect(
      filterPrivateEmployeeExpertRunsFromRecords([privateRunRow], byRunId, {
        userId: "emp-alice",
        companyId: "99999999-9999-4999-8999-999999999999",
      }),
    ).toHaveLength(0);

    const wsEvent = {
      companyId: ORG_ID,
      type: "heartbeat.run.status" as const,
      payload: { runId: launch3.runId },
    };
    expect(
      isPrivateEmployeeExpertEventVisibleToActor(wsEvent, taskDesc, { userId: "emp-alice", companyId: ORG_ID }),
    ).toBe(true);
    expect(
      isPrivateEmployeeExpertEventVisibleToActor(wsEvent, taskDesc, {
        userId: "emp-bob-colleague",
        companyId: ORG_ID,
      }),
    ).toBe(false);
    expect(cancelledRuns).toHaveLength(0);
    expect(revokedGatewayRuns).toEqual([
      { runId: launch1.runId, reason: "expired" },
      { runId: launch1.runId, reason: "expired" },
      { runId: launch3.runId, reason: "expired" },
    ]);
  });

  it("cancels active heartbeat run and revokes zero-trust gateway proxy lease on cancel intent", async () => {
    const store = createInMemoryEmployeeExpertsStore();
    const cancelHeartbeatRun = vi.fn();
    const revokeGatewayRun = vi.fn();

    const service = createEmployeeExpertsService({
      store,
      verifyCredential: (tok) => (tok === "tok_alice" ? OWNER_CRED : null),
      isIsolationVerified: () => true,
      now: FIXED_NOW,
      listOrgExperts: async () => ({
        catalogVersion: "cv_1",
        completeness: "complete",
        items: [
          {
            expertId: EXPERT_ID,
            displayName: "K8s Architect",
            disambiguation: null,
            summary: {
              disclosureState: "available",
              responsibility: null,
              capabilities: [],
              toolScope: [],
              updatedAt: null,
            },
            access: {
              readable: true,
              callableInOrg: true,
              callableReason: "granted",
              authContinuityDigest: "sha256:1",
            },
            availability: { acceptingTasks: "accepting", reason: null },
          },
        ],
      }),
      checkSessionScope: async ({ expertIds }) => ({
        scopeVerified: true,
        results: expertIds.map((id) => ({
          expertId: id,
          callableInScope: true,
          callableReason: "granted",
          acceptingTasks: "accepting",
          authContinuityDigest: "sha256:1",
        })),
      }),
    });

    const bridge = createEmployeeExpertRunnerBridge({
      store,
      now: FIXED_NOW,
      loadExpertProfile: async ({ orgId, expertId, delegationScope }) => ({
        adapterType: "paperclip_runner",
        harnessSupportsResume: true,
        profile: { orgId, expertId, delegationScope },
      }),
      loadTaskSessionParams: async () => null,
      ensurePrivateNativeIssue: async () => undefined,
      launchPrivateHeartbeatRun: async () => ({ runId: "run_cancel_target" }),
      cancelHeartbeatRun,
      revokeGatewayRun,
    });

    const worker = createEmployeeExpertDispatchWorker({
      store,
      now: FIXED_NOW,
      isIsolationVerified: () => true,
      dispatchRun: bridge.dispatchRun,
      onCancelRun: bridge.onCancelRun,
    });

    const created = await service.createTask({
      bearerToken: "tok_alice",
      orgId: ORG_ID,
      expertId: EXPERT_ID,
      delegationScope: DELEGATION_SCOPE,
      requestId: "req-cancel-1",
      taskText: "Long running analysis",
      payloadDigest: "sha256:cancel-1",
    });
    const taskId = created.body.taskId;
    await worker.pollOnce();

    await service.cancelTask({
      bearerToken: "tok_alice",
      orgId: ORG_ID,
      taskId,
    });
    const cancelPoll = await worker.pollOnce();
    expect(cancelPoll.completed).toBe(1);
    expect(cancelHeartbeatRun).toHaveBeenCalledWith("run_cancel_target", "Employee expert task cancelled");
    expect(revokeGatewayRun).toHaveBeenCalledWith("run_cancel_target", "cancelled");

    const cancelledTask = await store.findTaskById(taskId);
    expect(cancelledTask?.status).toBe("cancelled");
  });

  it("mirrors the assembled prompt into paperclipTaskMarkdown and issues a gateway lease bound to the pre-planned run id", async () => {
    const store = createInMemoryEmployeeExpertsStore();
    const leaseCalls: Array<{ taskId: string; runId: string; runGeneration: number }> = [];
    const revokedGatewayRuns: Array<{ runId: string; reason: string }> = [];
    const launchedRuns: Array<{ runId: string; input: PrivateHeartbeatRunLaunchInput }> = [];
    let grants = 0;

    const service = createEmployeeExpertsService({
      store,
      verifyCredential: (tok) => (tok === "tok_alice" ? OWNER_CRED : null),
      isIsolationVerified: () => true,
      now: FIXED_NOW,
      listOrgExperts: async () => ({
        catalogVersion: "cv_1",
        completeness: "complete",
        items: [{
          expertId: EXPERT_ID,
          displayName: "K8s Architect",
          disambiguation: null,
          summary: { disclosureState: "available", responsibility: null, capabilities: [], toolScope: [], updatedAt: null },
          access: { readable: true, callableInOrg: true, callableReason: "granted", authContinuityDigest: "sha256:abc" },
          availability: { acceptingTasks: "accepting", reason: null },
        }],
      }),
      checkSessionScope: async ({ expertIds }) => ({
        scopeVerified: true,
        results: expertIds.map((id) => ({
          expertId: id,
          callableInScope: true,
          callableReason: "granted",
          acceptingTasks: "accepting",
          authContinuityDigest: "sha256:abc",
        })),
      }),
    });

    const bridge = createEmployeeExpertRunnerBridge({
      store,
      now: FIXED_NOW,
      loadExpertProfile: async ({ orgId, expertId, delegationScope }) => ({
        adapterType: "paperclip_runner",
        harnessSupportsResume: true,
        profile: { orgId, expertId, delegationScope },
      }),
      loadTaskSessionParams: async () => null,
      ensurePrivateNativeIssue: async () => undefined,
      launchPrivateHeartbeatRun: async (input) => {
        const runId = input.runId ?? `run_fallback_${launchedRuns.length + 1}`;
        launchedRuns.push({ runId, input });
        return { runId };
      },
      cancelHeartbeatRun: async () => undefined,
      acquireGatewayLease: ({ task, runId, runGeneration }) => {
        grants += 1;
        leaseCalls.push({ taskId: task.taskId, runId, runGeneration });
        return { sessionToken: `tok_${grants}`, leaseExpiresAt: "2026-11-28T08:35:00Z" };
      },
      revokeGatewayRun: (runId, reason) => {
        revokedGatewayRuns.push({ runId, reason });
      },
    });

    const worker = createEmployeeExpertDispatchWorker({
      store,
      now: FIXED_NOW,
      isIsolationVerified: () => true,
      dispatchRun: bridge.dispatchRun,
      onCancelRun: bridge.onCancelRun,
    });

    const created = await service.createTask({
      bearerToken: "tok_alice",
      orgId: ORG_ID,
      expertId: EXPERT_ID,
      delegationScope: DELEGATION_SCOPE,
      requestId: "req-gateway-1",
      taskText: "Inspect the cluster topology.",
      payloadDigest: "sha256:gateway-1",
    });
    await worker.pollOnce();
    expect(launchedRuns).toHaveLength(1);
    expect(leaseCalls).toHaveLength(1);

    const launch = launchedRuns[0]!;
    // The lease binds to the pre-planned run id, so the run row can be
    // inserted with that exact id and the sandbox token is delivered later.
    expect(leaseCalls[0]!.runId).toBe(launch.runId);
    expect(leaseCalls[0]!.taskId).toBe(created.body.taskId);
    expect(leaseCalls[0]!.runGeneration).toBe(1);
    expect(launch.input.runId).toBe(launch.runId);
    expect(launch.input.contextSnapshot.expertGatewayProxySessionToken).toBe("tok_1");
    expect(launch.input.contextSnapshot.expertGatewayLeaseExpiresAt).toBe("2026-11-28T08:35:00Z");
    expect(launch.input.contextSnapshot.expertGatewayRunGeneration).toBe(1);
    // Break B: the native runner reads paperclipTaskMarkdown, not prompt.
    expect(launch.input.contextSnapshot.paperclipTaskMarkdown).toBe(launch.input.contextSnapshot.prompt);
    expect(String(launch.input.contextSnapshot.paperclipTaskMarkdown)).toContain("Inspect the cluster topology.");

    const finalTask = await bridge.handleRunTerminalOutcome({
      taskId: created.body.taskId,
      runId: launch.runId,
      runGeneration: 1,
      intentKind: "initial",
      outcome: "completed",
      result: { summary: "Topology collected." },
    });
    expect(finalTask.status).toBe("completed");
    expect(revokedGatewayRuns).toEqual([{ runId: launch.runId, reason: "expired" }]);
  });

  it("passes the run's pinned environment to the gateway lease decision and writes no credentials when it returns null", async () => {
    const store = createInMemoryEmployeeExpertsStore();
    const launchedRuns: Array<{ runId: string; input: PrivateHeartbeatRunLaunchInput }> = [];
    const leaseCalls: Array<{ runId: string; environmentId?: string }> = [];
    const binding = createEmployeeExpertIsolationBinding({
      environmentId: "env-direct-1",
      environmentConfig: {
        provider: "kubernetes", backend: "sandbox-cr", runnerLifecycleMode: "per_turn",
        reuseLease: false, sandboxApiVersion: "agents.x-k8s.io/v1alpha1",
        warmPool: { enabled: false }, expertZeroTrust: { enabled: false },
      },
      provider: {
        pluginId: "plugin-k8s-1",
        pluginKey: "paperclip.kubernetes-sandbox-provider",
        pluginVersion: "1.0.0",
        manifestDigest: "a".repeat(64),
        driverKey: "kubernetes",
        perTaskIsolation: true,
        reusableLeases: false,
        supportedMethods: ["environmentAcquireLease", "environmentReleaseLease", "environmentDestroyLease"],
      },
    });
    const service = createEmployeeExpertsService({
      store,
      verifyCredential: (tok) => (tok === "tok_alice" ? OWNER_CRED : null),
      resolveIsolationBinding: async () => binding,
      now: FIXED_NOW,
      listOrgExperts: async () => ({
        catalogVersion: "cv_1",
        completeness: "complete",
        items: [{
          expertId: EXPERT_ID,
          displayName: "K8s Architect",
          disambiguation: null,
          summary: { disclosureState: "available", responsibility: null, capabilities: [], toolScope: [], updatedAt: null },
          access: { readable: true, callableInOrg: true, callableReason: "granted", authContinuityDigest: "sha256:abc" },
          availability: { acceptingTasks: "accepting", reason: null },
        }],
      }),
      checkSessionScope: async ({ expertIds }) => ({
        scopeVerified: true,
        results: expertIds.map((expertId) => ({
          expertId,
          callableInScope: true,
          callableReason: "granted",
          acceptingTasks: "accepting",
          authContinuityDigest: "sha256:abc",
        })),
      }),
    });
    const bridge = createEmployeeExpertRunnerBridge({
      store,
      now: FIXED_NOW,
      loadExpertProfile: async ({ orgId, expertId, delegationScope }) => ({
        adapterType: "paperclip_runner",
        harnessSupportsResume: true,
        profile: { orgId, expertId, delegationScope },
      }),
      loadTaskSessionParams: async () => null,
      ensurePrivateNativeIssue: async () => undefined,
      launchPrivateHeartbeatRun: async (input) => {
        const runId = input.runId ?? "run_fallback";
        launchedRuns.push({ runId, input });
        return { runId };
      },
      cancelHeartbeatRun: async () => undefined,
      acquireGatewayLease: (input) => {
        leaseCalls.push({ runId: input.runId, environmentId: input.environmentId });
        return null;
      },
    });
    const worker = createEmployeeExpertDispatchWorker({
      store,
      now: FIXED_NOW,
      resolveIsolationBinding: async () => binding,
      dispatchRun: bridge.dispatchRun,
      onCancelRun: bridge.onCancelRun,
    });

    await service.createTask({
      bearerToken: "tok_alice",
      orgId: ORG_ID,
      expertId: EXPERT_ID,
      delegationScope: DELEGATION_SCOPE,
      requestId: "req-gateway-off-1",
      taskText: "Inspect the cluster topology.",
      payloadDigest: "sha256:gateway-off-1",
    });
    await worker.pollOnce();

    expect(launchedRuns).toHaveLength(1);
    expect(leaseCalls).toHaveLength(1);
    expect(leaseCalls[0]!.environmentId).toBe("env-direct-1");
    const snapshot = launchedRuns[0]!.input.contextSnapshot;
    expect(snapshot).not.toHaveProperty("expertGatewayProxySessionToken");
    expect(snapshot).not.toHaveProperty("expertGatewayLeaseExpiresAt");
    expect(snapshot).not.toHaveProperty("expertGatewayRunGeneration");
  });

  it("revokes the gateway lease when the private heartbeat insert fails", async () => {
    const store = createInMemoryEmployeeExpertsStore();
    const revokedGatewayRuns: Array<{ runId: string; reason: string }> = [];
    let leaseRunId: string | null = null;

    const service = createEmployeeExpertsService({
      store,
      verifyCredential: (tok) => (tok === "tok_alice" ? OWNER_CRED : null),
      isIsolationVerified: () => true,
      now: FIXED_NOW,
      listOrgExperts: async () => ({
        catalogVersion: "cv_1",
        completeness: "complete",
        items: [{
          expertId: EXPERT_ID,
          displayName: "K8s Architect",
          disambiguation: null,
          summary: { disclosureState: "available", responsibility: null, capabilities: [], toolScope: [], updatedAt: null },
          access: { readable: true, callableInOrg: true, callableReason: "granted", authContinuityDigest: "sha256:abc" },
          availability: { acceptingTasks: "accepting", reason: null },
        }],
      }),
      checkSessionScope: async ({ expertIds }) => ({
        scopeVerified: true,
        results: expertIds.map((id) => ({
          expertId: id,
          callableInScope: true,
          callableReason: "granted",
          acceptingTasks: "accepting",
          authContinuityDigest: "sha256:abc",
        })),
      }),
    });

    const bridge = createEmployeeExpertRunnerBridge({
      store,
      now: FIXED_NOW,
      loadExpertProfile: async ({ orgId, expertId, delegationScope }) => ({
        adapterType: "paperclip_runner",
        harnessSupportsResume: true,
        profile: { orgId, expertId, delegationScope },
      }),
      loadTaskSessionParams: async () => null,
      ensurePrivateNativeIssue: async () => undefined,
      launchPrivateHeartbeatRun: async () => {
        throw new Error("heartbeat insert failed");
      },
      cancelHeartbeatRun: async () => undefined,
      acquireGatewayLease: ({ runId }) => {
        leaseRunId = runId;
        return { sessionToken: "tok_fail", leaseExpiresAt: "2026-11-28T08:35:00Z" };
      },
      revokeGatewayRun: (runId, reason) => {
        revokedGatewayRuns.push({ runId, reason });
      },
    });

    const worker = createEmployeeExpertDispatchWorker({
      store,
      now: FIXED_NOW,
      isIsolationVerified: () => true,
      dispatchRun: bridge.dispatchRun,
      onCancelRun: bridge.onCancelRun,
    });

    await service.createTask({
      bearerToken: "tok_alice",
      orgId: ORG_ID,
      expertId: EXPERT_ID,
      delegationScope: DELEGATION_SCOPE,
      requestId: "req-launch-fail",
      taskText: "This launch will fail.",
      payloadDigest: "sha256:launch-fail",
    });
    const poll = await worker.pollOnce();
    expect(poll.requeued).toBe(1);
    expect(leaseRunId).not.toBeNull();
    expect(revokedGatewayRuns).toEqual([{ runId: leaseRunId, reason: "cancelled" }]);
  });

  it("propagates cancel and revoke failures instead of swallowing them", async () => {
    const store = createInMemoryEmployeeExpertsStore();
    const revokeGatewayRun = vi.fn();
    const bridge = createEmployeeExpertRunnerBridge({
      store,
      now: FIXED_NOW,
      loadExpertProfile: async () => null,
      loadTaskSessionParams: async () => null,
      ensurePrivateNativeIssue: async () => undefined,
      launchPrivateHeartbeatRun: async () => ({ runId: "run_x" }),
      cancelHeartbeatRun: () => {
        throw new Error("heartbeat cancel failed");
      },
      revokeGatewayRun,
    });

    await expect(bridge.onCancelRun({
      task: { runId: "run_x" } as never,
      intent: { kind: "cancel" } as never,
      nativeIssueId: "native_issue_x",
    })).rejects.toThrow("heartbeat cancel failed");
    // Revocation still ran even though heartbeat cancel threw.
    expect(revokeGatewayRun).toHaveBeenCalledWith("run_x", "cancelled");

    const revokeFailures: string[] = [];
    const revokeFailingBridge = createEmployeeExpertRunnerBridge({
      store,
      now: FIXED_NOW,
      loadExpertProfile: async () => null,
      loadTaskSessionParams: async () => null,
      ensurePrivateNativeIssue: async () => undefined,
      launchPrivateHeartbeatRun: async () => ({ runId: "run_y" }),
      cancelHeartbeatRun: () => {
        revokeFailures.push("cancel");
      },
      revokeGatewayRun: () => {
        throw new Error("gateway revoke failed");
      },
    });
    await expect(revokeFailingBridge.onCancelRun({
      task: { runId: "run_y" } as never,
      intent: { kind: "cancel" } as never,
      nativeIssueId: "native_issue_y",
    })).rejects.toThrow("gateway revoke failed");
    expect(revokeFailures).toEqual(["cancel"]);
  });
});

describe("Pg employee expert runner bridge zero-trust revocation gate", () => {
  function fakeDb(rows: unknown[]) {
    return {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => rows,
          }),
        }),
      }),
    } as never;
  }

  async function cancelWithSnapshotRows(rows: unknown[]) {
    const revokeRun = vi.fn(async () => true);
    const cancelRun = vi.fn(async () => undefined);
    const bridge = createPgEmployeeExpertRunnerBridge({
      db: fakeDb(rows),
      store: {} as never,
      heartbeat: {
        cancelRun,
        resumeQueuedRunsForAgent: vi.fn(async () => undefined),
      },
      expertGatewayAuthz: { revokeRun } as never,
      acquireGatewayLease: () => null,
    });
    await bridge.onCancelRun({
      task: { runId: "run-cancel-1" } as never,
      intent: { kind: "cancel" } as never,
      nativeIssueId: "native_issue_cancel",
    });
    expect(cancelRun).toHaveBeenCalledWith("run-cancel-1", "Employee expert task cancelled");
    return revokeRun;
  }

  it("revokes when the persisted run snapshot carries a gateway session token", async () => {
    const revokeRun = await cancelWithSnapshotRows([{
      contextSnapshot: { expertGatewayProxySessionToken: "tok-1", expertGatewayRunGeneration: 1 },
    }]);
    expect(revokeRun).toHaveBeenCalledExactlyOnceWith("run-cancel-1", "cancelled", { notifyMissingLease: true });
  });

  it("skips revocation and proxy notification when the persisted run has no gateway token", async () => {
    const revokeRun = await cancelWithSnapshotRows([{ contextSnapshot: { prompt: "direct run" } }]);
    expect(revokeRun).not.toHaveBeenCalled();
  });

  it("still revokes when the run row does not exist yet (dispatch failure rollback)", async () => {
    const revokeRun = await cancelWithSnapshotRows([]);
    expect(revokeRun).toHaveBeenCalledExactlyOnceWith("run-cancel-1", "cancelled", { notifyMissingLease: true });
  });
});
