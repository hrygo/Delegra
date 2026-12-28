import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { agents, agentTaskSessions, employeeExpertTasks, heartbeatRuns, issueThreadInteractions, issues, type Db } from "@paperclipai/db";
import { issueService } from "./issues.js";
import { buildHeartbeatRunIssueComment } from "./heartbeat-run-summary.js";
import { logger } from "../middleware/logger.js";
import {
  EmployeeExpertsError,
  type EmployeeExpertTaskRecord,
  type EmployeeExpertTaskStatus,
} from "./employee-experts.js";
import type { EmployeeExpertsStore } from "./employee-experts-store.js";
import type { CancelRunRequest, DispatchRunRequest } from "./employee-expert-dispatch-worker.js";
import { isEmployeeExpertIsolationBinding } from "./employee-expert-isolation.js";
import {
  assembleExpertSessionContext,
  type AssembledExpertSessionContext,
  type CompactedExpertTaskState,
  type ContextBudgetPolicy,
  type ExpertStaticProfile,
} from "./employee-expert-context-assembler.js";
import type { ExpertGatewayAuthorizationService } from "./native-runtime/expert-gateway-authorization.js";

export interface LoadedExpertRuntimeProfile {
  profile: ExpertStaticProfile;
  adapterType: string;
  harnessSupportsResume: boolean;
}

export interface PrivateHeartbeatRunLaunchInput {
  companyId: string;
  agentId: string;
  scopeKind: "issue";
  issueId: string;
  nativeIssueId: string;
  responsibleUserId: string;
  contextSnapshot: Record<string, unknown>;
  /** Pre-planned heartbeat_runs.id so the gateway lease can bind to it before insert. */
  runId?: string;
}

export interface AcquireExpertGatewayLeaseInput {
  task: EmployeeExpertTaskRecord;
  runId: string;
  runGeneration: number;
  /** The environment this run is bound to; used to decide zero-trust eligibility. */
  environmentId?: string;
}

export interface ExpertGatewayLeaseGrant {
  sessionToken: string;
  leaseExpiresAt: string;
}

export interface EmployeeExpertRunnerBridgeDeps {
  db?: Db;
  store: EmployeeExpertsStore;
  loadExpertProfile: (input: {
    orgId: string;
    expertId: string;
    delegationScope: string;
  }) => Promise<LoadedExpertRuntimeProfile | null>;
  loadTaskSessionParams: (input: {
    orgId: string;
    expertId: string;
    adapterType: string;
    taskKey: string;
  }) => Promise<Record<string, unknown> | null>;
  ensurePrivateNativeIssue: (input: { task: EmployeeExpertTaskRecord; nativeIssueId: string }) => Promise<void>;
  launchPrivateHeartbeatRun: (input: PrivateHeartbeatRunLaunchInput) => Promise<{ runId: string }>;
  cancelHeartbeatRun: (runId: string, reason: string) => Promise<void> | void;
  /** Issues a one-time zero-trust gateway lease; return null when this runtime has no gateway. */
  acquireGatewayLease?: (
    input: AcquireExpertGatewayLeaseInput,
  ) => Promise<ExpertGatewayLeaseGrant | null> | ExpertGatewayLeaseGrant | null;
  revokeGatewayRun?: (
    runId: string,
    reason: "cancelled" | "auth_revoked" | "budget_exhausted" | "expired",
  ) => Promise<unknown> | unknown;
  budget?: Partial<ContextBudgetPolicy>;
  now?: () => number;
}

export interface TerminalSourceInput {
  id?: string;
  label?: string;
  url?: string;
  value?: string;
  authorized?: boolean;
}

export interface TerminalArtifactInput {
  id: string;
  label?: string;
  url?: string;
  authorized?: boolean;
}

export interface HandleRunTerminalOutcomeInput {
  taskId: string;
  runId: string;
  runGeneration: number;
  intentKind: "initial" | "followup";
  outcome: "completed" | "waiting_user" | "failed" | "cancelled";
  result: unknown;
  sources?: readonly (string | TerminalSourceInput)[];
  artifacts?: readonly TerminalArtifactInput[];
  errorMessage?: string;
}

export interface ProjectedEmployeeExpertResultEnvelope {
  taskId: string;
  expertId: string;
  status: EmployeeExpertTaskStatus;
  runGeneration: number;
  resultVersion: number;
  rawResultCollapsed: true;
  synthesizedByMainAssistant: false;
  result: unknown;
  sources: string[];
  artifacts: Array<{ id: string; label?: string; url?: string }>;
  waitingUserNotice: string | null;
}

/**
 * Filters attributed sources fail-closed (Layer 5 synthesis guard):
 * entries carrying `authorized === false` (or lacking `authorized === true` when
 * structured authorization metadata is present) are stripped completely.
 */
export function filterAuthorizedSources(
  sources: readonly (string | TerminalSourceInput)[] | undefined,
): string[] {
  if (!Array.isArray(sources)) return [];
  const out: string[] = [];
  for (const item of sources) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    if (item.authorized !== true) continue;
    const text = (item.value ?? item.url ?? item.label ?? item.id ?? "").trim();
    if (text) out.push(text);
  }
  return out;
}

/**
 * Filters attributed artifacts fail-closed (Layer 5 synthesis guard):
 * only artifacts explicitly marked `authorized === true` pass through.
 */
export function filterAuthorizedArtifacts(
  artifacts: readonly TerminalArtifactInput[] | undefined,
): Array<{ id: string; label?: string; url?: string }> {
  if (!Array.isArray(artifacts)) return [];
  const out: Array<{ id: string; label?: string; url?: string }> = [];
  for (const item of artifacts) {
    if (!item || typeof item !== "object" || item.authorized !== true) continue;
    const id = item.id?.trim();
    if (!id) continue;
    out.push({
      id,
      ...(item.label?.trim() ? { label: item.label.trim() } : {}),
      ...(item.url?.trim() ? { url: item.url.trim() } : {}),
    });
  }
  return out;
}

/**
 * Layer 5 Reverse Projection to DSH Main Assistant:
 * guarantees raw expert output stays collapsed and distinct from main assistant
 * synthesis, with an explicit read-only `waitingUserNotice` when `waiting_user`.
 */
export function projectEmployeeExpertResultEnvelope(
  task: Pick<
    EmployeeExpertTaskRecord,
    "taskId" | "expertId" | "status" | "runGeneration" | "resultVersion" | "result" | "sources" | "artifacts"
  >,
): ProjectedEmployeeExpertResultEnvelope {
  return {
    taskId: task.taskId,
    expertId: task.expertId,
    status: task.status,
    runGeneration: task.runGeneration,
    resultVersion: task.resultVersion,
    rawResultCollapsed: true,
    synthesizedByMainAssistant: false,
    result: task.result,
    sources: [...task.sources],
    artifacts: task.artifacts.map((a) => ({ ...a })),
    waitingUserNotice:
      task.status === "waiting_user"
        ? "Expert task is waiting for employee follow-up input; submit a followup on the same taskId to resume."
        : null,
  };
}

function readCompactionHints(
  payload: Record<string, unknown> | undefined,
): Partial<Omit<CompactedExpertTaskState, "taskId" | "runGeneration" | "objective">> | undefined {
  const raw = payload?.compactionHints;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return raw as Partial<Omit<CompactedExpertTaskState, "taskId" | "runGeneration" | "objective">>;
}

/**
 * Builds the private `heartbeat_runs.context_snapshot` payload carrying
 * Stage B3-2 assembled prompt context, one-way SandboxClaim metadata,
 * `/run/delegra-refs/` staged read-only ref files, and Stage B2 ACL markers.
 */
export function buildPrivateExpertRunContextSnapshot(input: {
  task: EmployeeExpertTaskRecord;
  assembled: AssembledExpertSessionContext;
  isolationBinding?: DispatchRunRequest["isolationBinding"];
}): Record<string, unknown> {
  const { task, assembled, isolationBinding } = input;
  return {
    // Stage B2 ACL defense-in-depth markers (checked by employee-expert-acl.ts).
    employeeExpertTaskId: task.taskId,
    responsibleUserId: task.responsibleUserId,
    visibility: "private",
    originClient: "dsh",
    // Stage B3 session/isolation/context binding.
    taskId: task.taskId,
    taskKey: assembled.taskKey,
    issueId: assembled.nativeIssueId,
    nativeIssueId: assembled.nativeIssueId,
    runGeneration: assembled.runGeneration,
    contextMode: assembled.mode,
    delegationScope: task.delegationScope,
    shareAgentChatThread: false,
    neverReturnToPool: true,
    sandboxClaimName: assembled.executionContext.sandboxClaimName,
    workspaceId: assembled.executionContext.workspaceId,
    toolCacheNamespace: assembled.executionContext.toolCacheNamespace,
    prompt: assembled.composedPrompt,
    ...(assembled.runGeneration > 1 ? { employeeExpertCurrentTurn: assembled.currentTurnPrompt } : {}),
    ...(assembled.reuseRefsBlock ? { employeeExpertReadOnlyRefs: assembled.reuseRefsBlock } : {}),
    // The native runner prompt is built from `paperclipTaskMarkdown*`, not `prompt`.
    // Mirror the assembled brief here so the expert's system/user task text reaches
    // `runtime-selection.ts` instead of falling back to the private issue title.
    paperclipTaskMarkdown: assembled.composedPrompt,
    ...(assembled.resumeSessionParams ? { resumeSessionParams: assembled.resumeSessionParams } : {}),
    stagedReadOnlyRefFiles: assembled.stagedReadOnlyRefFiles,
    demotedToIndexRefs: assembled.demotedToIndexRefs,
    estimatedInputTokens: assembled.estimatedInputTokens,
    ...(isEmployeeExpertIsolationBinding(isolationBinding)
      ? { employeeExpertIsolationBinding: isolationBinding }
      : {}),
  };
}

/**
 * Stage B3-3 End-to-End Runner Bridge connecting the Stage B3-1 Dispatch Worker
 * and Stage B3-2 Context Assembler to Delegra's private `heartbeat_runs`,
 * `agent_task_sessions`, zero-trust gateway proxy revocation, and `publishTaskResult`.
 */
export function createEmployeeExpertRunnerBridge(deps: EmployeeExpertRunnerBridgeDeps) {
  const now = deps.now ?? (() => Date.now());

  async function dispatchRun(request: DispatchRunRequest): Promise<{ runId: string }> {
    const { task, intent, executionContext, reuseRefSnapshots } = request;
    if (intent.kind === "cancel") {
      throw new EmployeeExpertsError(
        "EXPERT_TASK_STATE_CONFLICT",
        "Cancel intents must short-circuit via onCancelRun.",
      );
    }

    const loaded = await deps.loadExpertProfile({
      orgId: task.orgId,
      expertId: task.expertId,
      delegationScope: task.delegationScope,
    });
    if (!loaded) {
      throw new EmployeeExpertsError("EXPERT_NOT_FOUND", "Target expert agent was not found.");
    }

    const existingSessionParams =
      intent.kind === "followup"
        ? await deps.loadTaskSessionParams({
            orgId: task.orgId,
            expertId: task.expertId,
            adapterType: loaded.adapterType,
            taskKey: executionContext.threadId,
          })
        : null;

    const currentTurnTaskText =
      typeof intent.payload?.taskText === "string" && intent.payload.taskText.trim()
        ? intent.payload.taskText
        : task.taskText;

    const assembled = assembleExpertSessionContext({
      task: {
        ...task,
        runGeneration: intent.runGeneration,
      },
      intentKind: intent.kind,
      currentTurnTaskText,
      expertProfile: loaded.profile,
      executionContext,
      existingSessionParams,
      harnessSupportsResume: loaded.harnessSupportsResume,
      reuseRefSnapshots,
      compactionHints: readCompactionHints(intent.payload),
      budget: deps.budget,
    });

    const contextSnapshot = buildPrivateExpertRunContextSnapshot({ task, assembled, isolationBinding: request.isolationBinding });
    const plannedRunId = deps.acquireGatewayLease ? randomUUID() : undefined;
    let gatewayLeaseIssued = false;
    if (plannedRunId) {
      const lease = await deps.acquireGatewayLease!({
        task,
        runId: plannedRunId,
        runGeneration: intent.runGeneration,
        ...(request.isolationBinding ? { environmentId: request.isolationBinding.environmentId } : {}),
      });
      if (lease) {
        // One-time token is delivered to the sandbox Secret/tmpfs by the
        // environment runtime; never a user model credential.
        contextSnapshot.expertGatewayProxySessionToken = lease.sessionToken;
        contextSnapshot.expertGatewayLeaseExpiresAt = lease.leaseExpiresAt;
        contextSnapshot.expertGatewayRunGeneration = intent.runGeneration;
        gatewayLeaseIssued = true;
      }
    }
    try {
      await deps.ensurePrivateNativeIssue({ task, nativeIssueId: assembled.nativeIssueId });

      return await deps.launchPrivateHeartbeatRun({
        companyId: task.orgId,
        agentId: task.expertId,
        scopeKind: "issue",
        issueId: assembled.nativeIssueId,
        nativeIssueId: assembled.nativeIssueId,
        responsibleUserId: task.responsibleUserId,
        contextSnapshot,
        ...(plannedRunId ? { runId: plannedRunId } : {}),
      });
    } catch (error) {
      // No run row will reference this lease; retire it now instead of waiting for TTL.
      if (plannedRunId && gatewayLeaseIssued && deps.revokeGatewayRun) {
        await Promise.resolve(deps.revokeGatewayRun(plannedRunId, "cancelled")).catch(() => undefined);
      }
      throw error;
    }
  }

  async function onCancelRun(request: CancelRunRequest): Promise<void> {
    const runId = request.task.runId;
    if (!runId) return;
    const failures: unknown[] = [];
    try {
      await Promise.resolve(deps.cancelHeartbeatRun(runId, "Employee expert task cancelled"));
    } catch (error) {
      failures.push(error);
    }
    if (deps.revokeGatewayRun) {
      try {
        await Promise.resolve(deps.revokeGatewayRun(runId, "cancelled"));
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw failures[0];
  }

  async function handleRunTerminalOutcome(
    input: HandleRunTerminalOutcomeInput,
  ): Promise<EmployeeExpertTaskRecord> {
    const sources = filterAuthorizedSources(input.sources);
    const artifacts = filterAuthorizedArtifacts(input.artifacts);

    if (deps.revokeGatewayRun) {
      await deps.revokeGatewayRun(input.runId, input.outcome === "cancelled" ? "cancelled" : "expired");
    }

    const updated = await deps.store.publishTaskResult({
      taskId: input.taskId,
      runId: input.runId,
      runGeneration: input.runGeneration,
      status: input.outcome,
      result: input.result,
      sources,
      artifacts,
    });

    await deps.store.completeDispatchIntent({
      taskId: input.taskId,
      runGeneration: input.runGeneration,
      kind: input.intentKind,
      status: input.outcome === "failed" ? "failed" : "completed",
      ...(input.errorMessage ? { lastError: input.errorMessage } : {}),
      now,
    });

    return updated;
  }

  async function reconcileTerminalRuns(): Promise<void> {
    if (!deps.db) return;
    const boundRuns = await deps.db
      .select({
        taskId: employeeExpertTasks.taskId,
        companyId: heartbeatRuns.companyId,
        issueId: heartbeatRuns.issueId,
        runId: heartbeatRuns.id,
        runGeneration: employeeExpertTasks.runGeneration,
        runStatus: heartbeatRuns.status,
        finishedAt: heartbeatRuns.finishedAt,
        taskStatus: employeeExpertTasks.status,
        resultJson: heartbeatRuns.resultJson,
        error: heartbeatRuns.error,
      })
      .from(employeeExpertTasks)
      .innerJoin(heartbeatRuns, and(
        eq(heartbeatRuns.id, sql`case when ${employeeExpertTasks.runId} ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then ${employeeExpertTasks.runId}::uuid end`),
        eq(employeeExpertTasks.orgId, sql`${heartbeatRuns.companyId}::text`),
      ))
      .where(and(
        inArray(employeeExpertTasks.status, ["queued", "running"]),
        inArray(heartbeatRuns.status, ["queued", "running", "succeeded", "failed", "timed_out", "cancelled", "interrupted"]),
      ));

    for (const row of boundRuns) {
      try {
        // A dispatch receipt only binds a run. Admission and requeue happen independently.
        if (row.runStatus === "queued" || row.runStatus === "running") {
          if (row.taskStatus !== row.runStatus) {
            await deps.db.update(employeeExpertTasks)
              .set({ status: row.runStatus, updatedAt: new Date() })
              .where(and(
                eq(employeeExpertTasks.taskId, row.taskId),
                eq(employeeExpertTasks.runGeneration, row.runGeneration),
                eq(employeeExpertTasks.runId, row.runId),
                eq(employeeExpertTasks.status, row.taskStatus),
                eq(employeeExpertTasks.cancelRequested, false),
              ));
          }
          continue;
        }
        const task = await deps.store.findTaskById(row.taskId);
        if (!task || task.runId !== row.runId || task.runGeneration !== row.runGeneration || task.cancelRequested) continue;
        const intent = (await deps.store.listDispatchIntents(task.taskId)).find((candidate) =>
          candidate.runGeneration === row.runGeneration
          && candidate.status === "dispatched"
          && candidate.kind !== "cancel",
        );
        if (!intent || intent.kind === "cancel") continue;

        const resultJson = row.resultJson && typeof row.resultJson === "object" && !Array.isArray(row.resultJson)
          ? row.resultJson as Record<string, unknown>
          : {};
        const nativeResult = resultJson.nativeResult;
        const baseResult = nativeResult && typeof nativeResult === "object" && !Array.isArray(nativeResult)
          ? nativeResult
          : { summary: buildHeartbeatRunIssueComment(resultJson) };
        const pendingQuestions = row.runStatus === "succeeded" && row.issueId
          ? await deps.db.select({
              id: issueThreadInteractions.id,
              title: issueThreadInteractions.title,
              summary: issueThreadInteractions.summary,
              payload: issueThreadInteractions.payload,
            }).from(issueThreadInteractions).where(and(
              eq(issueThreadInteractions.companyId, row.companyId),
              eq(issueThreadInteractions.issueId, row.issueId),
              eq(issueThreadInteractions.sourceRunId, row.runId),
              eq(issueThreadInteractions.kind, "ask_user_questions"),
              eq(issueThreadInteractions.status, "pending"),
            ))
          : [];
        const result = pendingQuestions.length > 0
          ? {
              ...(baseResult as Record<string, unknown>),
              waitingForUser: pendingQuestions.map((question) => {
                const payload = question.payload as {
                  title?: string | null;
                  questions?: unknown[];
                  questionSet?: { title?: string; questions?: unknown[] };
                };
                return {
                  interactionId: question.id,
                  title: question.title ?? payload.title ?? payload.questionSet?.title ?? null,
                  summary: question.summary,
                  questions: payload.questionSet?.questions ?? payload.questions ?? [],
                };
              }),
            }
          : baseResult;
        // The runner can persist the terminal state before its result. Leave the
        // intent dispatched so the next poll can pick up the committed payload.
        const missingResult = row.runStatus === "succeeded" && !pendingQuestions.length
          && !Object.values(baseResult).some(value =>
            typeof value === "string" ? value.trim().length > 0 : value != null);
        if (missingResult && (!row.finishedAt || Date.now() - row.finishedAt.getTime() < 60_000)) continue;

        const outcome = missingResult ? "failed" : row.runStatus === "succeeded"
          ? pendingQuestions.length > 0 ? "waiting_user" : "completed"
          : row.runStatus === "cancelled" ? "cancelled" : "failed";

        await handleRunTerminalOutcome({
          taskId: task.taskId,
          runId: row.runId,
          runGeneration: row.runGeneration,
          intentKind: intent.kind,
          outcome,
          result,
          errorMessage: missingResult ? "Runner result was not persisted" : outcome === "failed" ? row.error ?? row.runStatus : undefined,
        });
      } catch (error) {
        logger.warn({ taskId: row.taskId, runId: row.runId, errorType: error instanceof Error ? error.name : typeof error }, "Employee expert terminal run reconciliation failed; will retry");
      }
    }
  }

  return {
    dispatchRun,
    onCancelRun,
    handleRunTerminalOutcome,
    reconcileTerminalRuns,
    projectEnvelope: projectEmployeeExpertResultEnvelope,
  };
}

export type EmployeeExpertRunnerBridge = ReturnType<typeof createEmployeeExpertRunnerBridge>;

/**
 * Production PostgreSQL + Heartbeat + Zero-Trust Gateway Proxy wiring for Stage B3-3.
 */
export function createPgEmployeeExpertRunnerBridge(deps: {
  db: Db;
  store: EmployeeExpertsStore;
  heartbeat: {
    cancelRun: (runId: string, reason?: string) => Promise<unknown>;
    resumeQueuedRunsForAgent: (companyId: string, agentId: string) => Promise<unknown>;
  };
  expertGatewayAuthz?: Pick<ExpertGatewayAuthorizationService, "revokeRun">;
  /** Issues the per-run zero-trust gateway lease (token never reaches sandbox env). */
  acquireGatewayLease?: (
    input: AcquireExpertGatewayLeaseInput,
  ) => Promise<ExpertGatewayLeaseGrant | null> | ExpertGatewayLeaseGrant | null;
  budget?: Partial<ContextBudgetPolicy>;
}): EmployeeExpertRunnerBridge {
  return createEmployeeExpertRunnerBridge({
    db: deps.db,
    store: deps.store,
    budget: deps.budget,
    async loadExpertProfile({ orgId, expertId, delegationScope }) {
      const [agent] = await deps.db
        .select()
        .from(agents)
        .where(and(eq(agents.companyId, orgId), eq(agents.id, expertId)))
        .limit(1);
      if (!agent) return null;
      const metadata = (agent.metadata ?? {}) as Record<string, unknown>;
      const capabilities = Array.isArray(metadata.capabilityTags)
        ? metadata.capabilityTags.filter((x): x is string => typeof x === "string")
        : agent.capabilities
          ? [agent.capabilities]
          : [];
      return {
        adapterType: agent.adapterType,
        harnessSupportsResume: agent.adapterType === "paperclip_runner" || agent.adapterType === "codex_local" || agent.adapterType === "claude_local",
        profile: {
          orgId,
          expertId,
          expertName: agent.name,
          persona: agent.title ?? agent.capabilities ?? undefined,
          capabilities,
          delegationScope,
        },
      };
    },
    async loadTaskSessionParams({ orgId, expertId, adapterType, taskKey }) {
      const [session] = await deps.db
        .select({ sessionParamsJson: agentTaskSessions.sessionParamsJson })
        .from(agentTaskSessions)
        .where(
          and(
            eq(agentTaskSessions.companyId, orgId),
            eq(agentTaskSessions.agentId, expertId),
            eq(agentTaskSessions.adapterType, adapterType),
            eq(agentTaskSessions.taskKey, taskKey),
          ),
        )
        .limit(1);
      return session?.sessionParamsJson ?? null;
    },
    async ensurePrivateNativeIssue({ task, nativeIssueId }) {
      const [existing] = await deps.db.select({
        status: issues.status,
        responsibleUserId: issues.responsibleUserId,
        id: issues.id,
        companyId: issues.companyId,
        assigneeAgentId: issues.assigneeAgentId,
        visibility: issues.visibility,
        privacyRootIssueId: issues.privacyRootIssueId,
        originKind: issues.originKind,
        originId: issues.originId,
      }).from(issues).where(eq(issues.id, nativeIssueId)).limit(1);
      const matchesTask = (row: typeof existing) => Boolean(row
        && row.responsibleUserId === task.responsibleUserId
        && row.companyId === task.orgId
        && row.assigneeAgentId === task.expertId
        && row.visibility === "private"
        && row.privacyRootIssueId === nativeIssueId
        && row.originKind === "employee_expert_task"
        && row.originId === task.taskId);
      if (existing) {
        if (!matchesTask(existing)) throw new EmployeeExpertsError(
          "EXPERT_TASK_STATE_CONFLICT", "Native execution issue is bound to a different private task.",
        );
        if (task.runGeneration > 1 && existing.status === "done") {
          await issueService(deps.db).update(nativeIssueId, { status: "todo" });
        }
        return;
      }
      try {
        await issueService(deps.db).create(task.orgId, {
          id: nativeIssueId,
          title: `Private expert task ${task.taskId}`,
          description: task.taskText,
          createdByUserId: task.responsibleUserId,
          status: "todo",
          assigneeAgentId: task.expertId,
          visibility: "private",
          responsibleUserId: task.responsibleUserId,
          trustExplicitResponsibleUserId: true,
          originKind: "employee_expert_task",
          originId: task.taskId,
          idempotencyKey: `employee-expert:${task.taskId}`,
        });
      } catch (error) {
        const [raced] = await deps.db.select({
          status: issues.status,
          responsibleUserId: issues.responsibleUserId,
          id: issues.id,
          companyId: issues.companyId,
          assigneeAgentId: issues.assigneeAgentId,
          visibility: issues.visibility,
          privacyRootIssueId: issues.privacyRootIssueId,
          originKind: issues.originKind,
          originId: issues.originId,
        }).from(issues).where(eq(issues.id, nativeIssueId)).limit(1);
        if (matchesTask(raced)) return;
        throw error;
      }
    },
    async launchPrivateHeartbeatRun(input) {
      const [run] = await deps.db
        .insert(heartbeatRuns)
        .values({
          ...(input.runId ? { id: input.runId } : {}),
          companyId: input.companyId,
          agentId: input.agentId,
          scopeKind: input.scopeKind,
          issueId: input.issueId,
          nativeIssueId: input.nativeIssueId,
          invocationSource: "on_demand",
          triggerDetail: "system",
          status: "queued",
          responsibleUserId: input.responsibleUserId,
          contextSnapshot: input.contextSnapshot,
        })
        .returning({ id: heartbeatRuns.id });
      if (!run) {
        throw new Error("Failed to insert private employee expert heartbeat_run row.");
      }
      // Best-effort wake of the agent's run queue; durable row stays queued even if wake defers.
      void deps.heartbeat.resumeQueuedRunsForAgent(input.companyId, input.agentId).catch(() => undefined);
      return { runId: run.id };
    },
    async cancelHeartbeatRun(runId, reason) {
      await deps.heartbeat.cancelRun(runId, reason);
    },
    acquireGatewayLease: deps.acquireGatewayLease,
    revokeGatewayRun: deps.expertGatewayAuthz
      ? async (runId, reason) => {
          if (!(await runCarriesExpertGatewayLease(deps.db, runId))) return false;
          return deps.expertGatewayAuthz!.revokeRun(runId, reason, { notifyMissingLease: true });
        }
      : undefined,
  });
}

/**
 * Zero-trust gateway leases are written onto a run's context snapshot when
 * issued. Runs that exist without one (zero-trust disabled) never touch the
 * proxy revocation channel. A run row that does not exist yet (dispatch
 * failure rollback) must still be revoked: the lease is issued before the row
 * is inserted.
 */
async function runCarriesExpertGatewayLease(db: Db, runId: string): Promise<boolean> {
  try {
    const [row] = await db
      .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .limit(1);
    // No persisted run snapshot to prove absence: keep the original revoke path.
    if (!row) return true;
    const snapshot = row.contextSnapshot;
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return false;
    const token = (snapshot as Record<string, unknown>).expertGatewayProxySessionToken;
    return typeof token === "string" && token.trim().length > 0;
  } catch {
    // If the snapshot cannot be read, fall through to revocation as before.
    return true;
  }
}
