import { describe, expect, it } from "vitest";
import {
  createEmployeeExpertsService,
  EmployeeExpertsError,
  type EmployeeCredentialContext,
} from "../services/employee-experts.js";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const EXPERT_ID = "22222222-2222-4222-8222-222222222222";
const DELEGATION_SCOPE = `org:${ORG_ID}`;

const CRED: EmployeeCredentialContext = {
  orgId: ORG_ID,
  instanceId: "inst-1",
  issuer: "https://iam.example.com",
  subject: "emp-alice",
  verifiedAt: "2026-11-28T08:00:00Z",
  validUntil: "2026-11-28T09:00:00Z",
  activeOrgIds: [ORG_ID],
};

function makeService(now: () => number) {
  return createEmployeeExpertsService({
    verifyCredential: (tok) => (tok === "tok_alice" ? CRED : null),
    isIsolationVerified: () => true,
    now,
    taskRateLimit: { windowMs: 60_000, max: 2 },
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
}

function createTask(service: ReturnType<typeof makeService>, requestId: string) {
  return service.createTask({
    bearerToken: "tok_alice",
    orgId: ORG_ID,
    expertId: EXPERT_ID,
    delegationScope: DELEGATION_SCOPE,
    requestId,
    taskText: `Task ${requestId}`,
    payloadDigest: `sha256:${requestId}`,
  });
}

describe("employee expert task creation rate limit", () => {
  it("rejects creations past the sliding-window cap with 429 EXPERT_RATE_LIMITED", async () => {
    const clock = Date.parse("2026-11-28T08:00:00Z");
    const service = makeService(() => clock);

    await createTask(service, "req-1");
    await createTask(service, "req-2");

    const error = await createTask(service, "req-3").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(EmployeeExpertsError);
    expect((error as EmployeeExpertsError).code).toBe("EXPERT_RATE_LIMITED");
    expect((error as EmployeeExpertsError).status).toBe(429);
    expect((error as EmployeeExpertsError).retryable).toBe(true);
  });

  it("does not consume budget on idempotent replays and refills after the window", async () => {
    let clock = Date.parse("2026-11-28T08:00:00Z");
    const service = makeService(() => clock);

    const first = await createTask(service, "req-1");
    await createTask(service, "req-2");

    // Replaying the first request returns the same task without a new creation.
    const replay = await createTask(service, "req-1");
    expect(replay.httpStatus).toBe(200);
    expect(replay.body).toMatchObject({ idempotentReplay: true, taskId: first.body.taskId });
    await expect(createTask(service, "req-3")).rejects.toMatchObject({ code: "EXPERT_RATE_LIMITED" });

    clock += 60_001;
    await expect(createTask(service, "req-4")).resolves.toMatchObject({ httpStatus: 201 });
  });

  it("is disabled when max is 0", async () => {
    const clock = Date.parse("2026-11-28T08:00:00Z");
    const service = createEmployeeExpertsService({
      verifyCredential: (tok) => (tok === "tok_alice" ? CRED : null),
      isIsolationVerified: () => true,
      now: () => clock,
      taskRateLimit: { windowMs: 60_000, max: 0 },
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

    for (let index = 0; index < 5; index += 1) {
      await expect(createTask(service, `req-enabled-${index}`)).resolves.toMatchObject({ httpStatus: 201 });
    }
  });
});
