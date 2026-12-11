import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "@paperclipai/db";
import { createPgEmployeeExpertsStore } from "../services/employee-experts-store.js";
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

  it("atomically persists, deduplicates, dispatches, follows up, and publishes terminal results", async () => {
    const store = createPgEmployeeExpertsStore(db);
    const now = Date.parse("2026-12-10T12:00:00.000Z");
    const taskId = `task_${randomUUID()}`;
    const task = {
      taskId,
      orgId: "org_integration",
      instanceId: "delegra-integration",
      issuer: "https://iam.example.test",
      responsibleUserId: "employee-1",
      visibility: "private" as const,
      originClient: "dsh" as const,
      originSessionRef: null,
      expertId: "expert-1",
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

    const followup = await store.createFollowupAtomically({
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
      taskText: "Compare against the prior quarter",
      reuseRefs: [],
    });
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
  });
});
