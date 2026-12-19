import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issues } from "@paperclipai/db";
import type { AdapterSandboxExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { assignedWorkSweep } from "./assigned-work-sweep.js";
import { connectionString, db, seed, useWorkspaceRecoveryFixture } from "../__tests__/workspace-recovery-fixture.js";

const targets = vi.hoisted(() => new Map<string, AdapterSandboxExecutionTarget>());
vi.mock("../environment-execution-target.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../environment-execution-target.js")>();
  return {
    ...actual,
    resolveEnvironmentExecutionTarget: async (input: Parameters<typeof actual.resolveEnvironmentExecutionTarget>[0]) =>
      (input.leaseId ? targets.get(input.leaseId) : undefined) ?? actual.resolveEnvironmentExecutionTarget(input),
  };
});

describe("assigned work sweep employee-expert exclusions", () => {
  useWorkspaceRecoveryFixture(targets);
  beforeEach(() => {
    vi.stubEnv("DATABASE_URL", connectionString);
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "63".repeat(32));
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("keeps private employee-expert native issues out of ordinary assigned-work recovery", async () => {
    const f = await seed();
    await db.update(issues).set({ originKind: "employee_expert_task", originId: "task_private_test" })
      .where(eq(issues.id, f.issueId));
    const sweep = assignedWorkSweep(db, { enqueueWakeup: async () => null });

    expect(await sweep.checkIssue({ companyId: f.companyId, issueId: f.issueId })).toBeNull();
    expect((await sweep.listSuspects({ companyId: f.companyId }, null, 50)).map(row => row.id)).not.toContain(f.issueId);
  });
});
