import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, issueComments, issues, principalPermissionGrants } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { deriveExpertNativeIssueUuidV5 } from "../services/employee-expert-isolation.js";
import { createPgEmployeeExpertsAdapters, createPgEmployeeExpertsStore } from "../services/employee-experts-store.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("PostgreSQL employee expert task store", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("employee-experts-store-");
    db = createDb(database.connectionString);
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  it("excludes hidden agents and marks direct adapters unavailable for employee delegation", async () => {
    const companyId = randomUUID();
    const principal = { orgId: companyId, issuer: "https://iam.example.test", subject: randomUUID() };
    await db.insert(companies).values({ id: companyId, name: "Directory", issuePrefix: "DIR" });
    await db.insert(principalPermissionGrants).values({
      companyId, principalType: "user", principalId: principal.subject, permissionKey: "agents:invoke",
    });
    const rows = await db.insert(agents).values([
      { companyId, name: "Ready", adapterType: "paperclip_runner" },
      { companyId, name: "Direct", adapterType: "opencode_local" },
      { companyId, name: "Paused", status: "paused", adapterType: "paperclip_runner" },
      { companyId, name: "History", status: "terminated" },
      { companyId, name: "Pending", status: "pending_approval" },
    ]).returning();
    const adapters = createPgEmployeeExpertsAdapters(db);
    const { items } = await adapters.listOrgExperts(principal);
    expect(Object.fromEntries(items.map(item => [item.displayName, item.availability.acceptingTasks])))
      .toEqual({ Ready: "accepting", Direct: "unavailable", Paused: "paused" });
    const { results } = await adapters.checkSessionScope({
      ...principal, delegationScope: `org:${companyId}`, expertIds: rows.map(row => row.id),
    });
    expect(results.slice(-2)).toMatchObject([
      { callableInScope: false, acceptingTasks: "unknown" },
      { callableInScope: false, acceptingTasks: "unknown" },
    ]);
  });

  it("persists the task lifecycle and fences cleanup retries across workers", async () => {
    const store = createPgEmployeeExpertsStore(db);
    const now = Date.parse("2026-12-10T12:00:00.000Z");
    const taskId = `task_${randomUUID()}`;
    const task = {
      taskId,
      orgId: randomUUID(),
      instanceId: "delegra-integration",
      issuer: "https://iam.example.test",
      responsibleUserId: "employee-1",
      visibility: "private" as const,
      originClient: "dsh" as const,
      originSessionRef: null,
      expertId: randomUUID(),
      delegationScope: "org:org_integration",
      requestId: "request-initial",
      payloadDigest: "sha256:initial",
      taskText: "Analyze the supplied report",
      reuseRefs: [],
      status: "accepted" as const,
      acceptedAt: new Date(now).toISOString(),
      runId: null,
      runGeneration: 1,
      resultVersion: 0,
      cancelRequested: false,
      result: null,
      sources: [],
      artifacts: [],
    };
    const receipt = {
      orgId: task.orgId,
      issuer: task.issuer,
      subject: task.responsibleUserId,
      op: "create_task" as const,
      requestId: task.requestId,
      taskId,
      payloadDigest: task.payloadDigest,
      status: "accepted" as const,
      runGeneration: 1,
    };
    const dispatchIntent = {
      taskId,
      orgId: task.orgId,
      expertId: task.expertId,
      runGeneration: 1,
      kind: "initial" as const,
      payload: { taskText: task.taskText },
      status: "pending" as const,
    };

    await expect(
      store.acceptTaskAtomically({
        task,
        receipt,
        dispatchIntent,
        beforeCommitHook: () => {
          throw new Error("injected pre-commit failure");
        },
      }),
    ).rejects.toThrow("injected pre-commit failure");
    expect(await store.findTaskById(taskId)).toBeNull();
    expect(await store.findIdempotencyReceipt(receipt)).toBeNull();
    expect(await store.listDispatchIntents(taskId)).toHaveLength(0);

    const accepted = await store.acceptTaskAtomically({ task, receipt, dispatchIntent });
    expect(accepted.created).toBe(true);
    const replay = await store.acceptTaskAtomically({
      task: { ...task, taskText: "Must not replace accepted input" },
      receipt,
      dispatchIntent,
    });
    expect(replay.created).toBe(false);
    expect(replay.task.taskText).toBe(task.taskText);
    expect(await store.listDispatchIntents(taskId)).toHaveLength(1);

    const claim = await store.claimNextDispatchIntents({ workerId: "worker-1", now: () => now });
    expect(claim.claimed).toHaveLength(1);
    expect(await store.markDispatchIntentDispatched({
      taskId,
      runGeneration: 1,
      kind: "initial",
      workerId: "worker-1",
      runId: "run-1",
      now: () => now,
    })).toBe(true);

    const issueId = deriveExpertNativeIssueUuidV5(task.orgId, taskId);
    await db.insert(companies).values({ id: task.orgId, name: "Test", issuePrefix: "DEL" });
    await db.insert(agents).values({ id: task.expertId, companyId: task.orgId, name: "Expert" });
    await db.insert(issues).values({
      id: issueId, companyId: task.orgId, title: "Private expert task", visibility: "private",
      privacyRootIssueId: issueId, originKind: "employee_expert_task", originId: taskId,
      assigneeAgentId: task.expertId, responsibleUserId: task.responsibleUserId,
    });
    const comments = () => db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    const followupInput = {
      taskId,
      receipt: {
        orgId: task.orgId,
        issuer: task.issuer,
        subject: task.responsibleUserId,
        op: "followup" as const,
        requestId: "request-followup",
        taskId,
        payloadDigest: "sha256:followup",
      },
      taskText: "Compare against the prior quarter",
      reuseRefs: [],
    };
    await expect(store.createFollowupAtomically({
      ...followupInput, beforeCommitHook: () => { throw new Error("rollback"); },
    })).rejects.toThrow("rollback");
    expect(await comments()).toHaveLength(0);
    const followup = await store.createFollowupAtomically(followupInput);
    expect(followup.created).toBe(true);
    expect(followup.receipt.runGeneration).toBe(2);
    const followupReplay = await store.createFollowupAtomically({
      taskId,
      receipt: {
        orgId: task.orgId,
        issuer: task.issuer,
        subject: task.responsibleUserId,
        op: "followup",
        requestId: "request-followup",
        taskId,
        payloadDigest: "sha256:followup",
      },
      taskText: "Different retry text must be ignored by the store",
      reuseRefs: [],
    });
    expect(followupReplay.created).toBe(false);
    expect(followupReplay.receipt.runGeneration).toBe(2);
    expect(await comments()).toMatchObject([{
      authorUserId: task.responsibleUserId, authorAgentId: null, body: followupInput.taskText,
      clientRequestId: "employee-expert-followup:2",
    }]);

    const followupClaim = await store.claimNextDispatchIntents({ workerId: "worker-2", now: () => now + 1 });
    expect(followupClaim.claimed).toHaveLength(1);
    expect(followupClaim.claimed[0]?.kind).toBe("followup");
    expect(await store.markDispatchIntentDispatched({
      taskId,
      runGeneration: 2,
      kind: "followup",
      workerId: "worker-2",
      runId: "run-2",
      now: () => now + 1,
    })).toBe(true);

    const completed = await store.publishTaskResult({
      taskId,
      runId: "run-2",
      runGeneration: 2,
      status: "completed",
      result: { summary: "Quarterly comparison complete" },
      sources: ["report:q4"],
      artifacts: [{ id: "artifact-1", label: "Comparison" }],
    });
    expect(completed).toMatchObject({
      status: "completed",
      runGeneration: 2,
      resultVersion: 1,
      result: { summary: "Quarterly comparison complete" },
      sources: ["report:q4"],
    });
    expect(await store.findIdempotencyReceipt({ ...receipt, op: "followup", requestId: "request-followup" }))
      .toMatchObject({ status: "queued", runGeneration: 2 });
    expect((await store.listDispatchIntents(taskId)).map((intent) => intent.status)).toEqual([
      "dispatched",
      "dispatched",
    ]);

    const cleanupTaskId = `task_${randomUUID()}`;
    await store.acceptTaskAtomically({
      task: { ...task, taskId: cleanupTaskId, requestId: "request-cleanup" },
      receipt: { ...receipt, taskId: cleanupTaskId, requestId: "request-cleanup" },
      dispatchIntent: { ...dispatchIntent, taskId: cleanupTaskId },
    });
    const key = { taskId: cleanupTaskId, runGeneration: 1, kind: "initial" as const };
    const cleanup = { runId: randomUUID(), reason: "EXPERT_TASK_CANCELLED_DURING_DISPATCH" };
    expect((await store.claimNextDispatchIntents({ workerId: "worker-2", now: () => now + 2 })).claimed).toHaveLength(1);
    await store.requeueDispatchIntentWithBackoff({
      ...key,
      workerId: "worker-2",
      cleanup,
      lastError: "EXPERT_CANCEL_CLEANUP_FAILED",
      nextAttemptAt: new Date(now + 3).toISOString(),
      now: () => now + 2,
    });
    const restartedStore = createPgEmployeeExpertsStore(db);
    expect((await restartedStore.claimNextDispatchIntents({ workerId: "worker-3", now: () => now + 2 })).claimed).toEqual([]);
    const retry = await restartedStore.claimNextDispatchIntents({ workerId: "worker-3", now: () => now + 3 });
    expect(retry.claimed).toMatchObject([{
      ...key,
      payload: { _dispatchMeta: { leaseOwner: "worker-3", cleanupRunId: cleanup.runId, cleanupReason: cleanup.reason } },
    }]);
    await store.completeDispatchIntent({ ...key, workerId: "worker-2", status: "failed", now: () => now + 3 });
    expect(await restartedStore.listDispatchIntents(cleanupTaskId)).toMatchObject([{ status: "claimed" }]);
    await restartedStore.completeDispatchIntent({ ...key, workerId: "worker-3", status: "failed", lastError: cleanup.reason, now: () => now + 3 });
    expect(await restartedStore.listDispatchIntents(cleanupTaskId)).toMatchObject([
      { status: "failed", payload: { _dispatchMeta: { lastError: cleanup.reason } } },
    ]);
  });
});
