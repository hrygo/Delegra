import { describe, expect, it, vi } from "vitest";
import {
  createExpertGatewayLeaseAcquirer,
  isZeroTrustExpertEnvironment,
} from "../services/employee-expert-gateway-lease.js";

function fakeDb(...results: unknown[][]) {
  let call = 0;
  const db = {
    select: () => {
      const rows = results[call++] ?? [];
      return {
        from: () => ({
          where: () => ({
            limit: async () => rows,
          }),
        }),
      };
    },
  };
  return db as never;
}

const task = {
  taskId: "task-1",
  orgId: "org-1",
  expertId: "expert-1",
  responsibleUserId: "user-1",
} as never;

describe("expert gateway lease environment gate", () => {
  it("is false for a missing, inactive, or disabled environment", async () => {
    expect(await isZeroTrustExpertEnvironment(fakeDb([]), "env-1")).toBe(false);
    expect(await isZeroTrustExpertEnvironment(fakeDb([{ config: {} }]), "env-1")).toBe(false);
    expect(await isZeroTrustExpertEnvironment(
      fakeDb([{ config: { expertZeroTrust: { enabled: false } } }]),
      "env-1",
    )).toBe(false);
    expect(await isZeroTrustExpertEnvironment(fakeDb([]), undefined)).toBe(false);
    const exploding = { select: () => { throw new Error("should not query without environmentId"); } } as never;
    expect(await isZeroTrustExpertEnvironment(exploding, null)).toBe(false);
  });

  it("is true only when the environment explicitly enables zero-trust", async () => {
    expect(await isZeroTrustExpertEnvironment(
      fakeDb([{ config: { expertZeroTrust: { enabled: true, gatewayProxyUrl: "http://proxy.test" } } }]),
      "env-1",
    )).toBe(true);
  });

  it("does not issue a lease when the environment lacks zero-trust or lease issuance is disabled", async () => {
    const issueLease = vi.fn();
    const acquire = createExpertGatewayLeaseAcquirer({
      db: fakeDb([{ config: { expertZeroTrust: { enabled: false } } }]),
      leaseEnabled: true,
      allowedModels: [],
      upstreamHeaders: { Authorization: "Bearer upstream" },
      issueLease,
    });
    await expect(acquire({ task, runId: "run-1", runGeneration: 1, environmentId: "env-1" })).resolves.toBeNull();
    expect(issueLease).not.toHaveBeenCalled();

    const missingEnvironment = createExpertGatewayLeaseAcquirer({
      db: fakeDb([]),
      leaseEnabled: true,
      allowedModels: [],
      upstreamHeaders: { Authorization: "Bearer upstream" },
      issueLease,
    });
    await expect(missingEnvironment({ task, runId: "run-1", runGeneration: 1, environmentId: "env-1" }))
      .resolves.toBeNull();

    const disabledUpstream = createExpertGatewayLeaseAcquirer({
      db: fakeDb([{ config: { expertZeroTrust: { enabled: true } } }]),
      leaseEnabled: false,
      allowedModels: [],
      upstreamHeaders: {},
      issueLease,
    });
    await expect(disabledUpstream({ task, runId: "run-1", runGeneration: 1, environmentId: "env-1" }))
      .resolves.toBeNull();
    expect(issueLease).not.toHaveBeenCalled();
  });

  it("issues a lease when the pinned environment enables zero-trust", async () => {
    const issueLease = vi.fn(async () => ({
      sessionToken: "session-token-1",
      runId: "run-1",
      runGeneration: 1,
      leaseExpiresAt: "2026-11-28T08:35:00Z",
    }));
    const acquire = createExpertGatewayLeaseAcquirer({
      db: fakeDb(
        [{ config: { expertZeroTrust: { enabled: true, gatewayProxyUrl: "http://proxy.test" } } }],
        [{ adapterConfig: { model: "test-model" } }],
      ),
      leaseEnabled: true,
      allowedModels: [],
      upstreamHeaders: { Authorization: "Bearer upstream" },
      issueLease,
    });
    await expect(acquire({ task, runId: "run-1", runGeneration: 1, environmentId: "env-1" })).resolves.toEqual({
      sessionToken: "session-token-1",
      leaseExpiresAt: "2026-11-28T08:35:00Z",
    });
    expect(issueLease).toHaveBeenCalledWith(expect.objectContaining({
      runId: "run-1",
      runGeneration: 1,
      agentId: "expert-1",
      companyId: "org-1",
      userId: "user-1",
      allowedModels: ["test-model"],
      wireApi: "responses",
    }));
  });
});
