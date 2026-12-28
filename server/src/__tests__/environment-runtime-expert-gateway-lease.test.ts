import { describe, expect, it } from "vitest";
import {
  readExpertGatewayLeaseForEnvironment,
  readExpertGatewayLeaseForRun,
} from "../services/environment-runtime.js";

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

describe("readExpertGatewayLeaseForRun", () => {
  it("returns the token and generation stored on the private run snapshot", async () => {
    const db = fakeDb([{
      contextSnapshot: {
        expertGatewayProxySessionToken: "session-token-1",
        expertGatewayRunGeneration: 2,
        expertGatewayLeaseExpiresAt: "2026-11-28T08:35:00Z",
      },
    }]);
    await expect(readExpertGatewayLeaseForRun(db, "run-1")).resolves.toEqual({
      sessionToken: "session-token-1",
      runGeneration: 2,
    });
  });

  it("returns null when the run carries no gateway lease", async () => {
    await expect(readExpertGatewayLeaseForRun(fakeDb([{ contextSnapshot: { prompt: "hi" } }]), "run-1"))
      .resolves.toBeNull();
    await expect(readExpertGatewayLeaseForRun(fakeDb([]), "run-1")).resolves.toBeNull();
  });

  it("rejects malformed snapshots fail-closed", async () => {
    const cases: unknown[] = [
      [{ contextSnapshot: ["not", "an", "object"] }],
      [{ contextSnapshot: { expertGatewayProxySessionToken: "   ", expertGatewayRunGeneration: 1 } }],
      [{ contextSnapshot: { expertGatewayProxySessionToken: "tok", expertGatewayRunGeneration: 0 } }],
      [{ contextSnapshot: { expertGatewayProxySessionToken: "tok", expertGatewayRunGeneration: 1.5 } }],
      [{ contextSnapshot: { expertGatewayProxySessionToken: "tok" } }],
      [{ contextSnapshot: null }],
    ];
    for (const rows of cases) {
      await expect(readExpertGatewayLeaseForRun(fakeDb(rows as unknown[]), "run-1")).resolves.toBeNull();
    }
  });

  it("does not query when there is no heartbeat run id", async () => {
    const explodingDb = {
      select: () => {
        throw new Error("should not query");
      },
    } as never;
    await expect(readExpertGatewayLeaseForRun(explodingDb, null)).resolves.toBeNull();
    await expect(readExpertGatewayLeaseForRun(explodingDb, undefined)).resolves.toBeNull();
  });
});

describe("readExpertGatewayLeaseForEnvironment", () => {
  it("skips the lease lookup entirely when zero-trust is off or absent", async () => {
    const explodingDb = {
      select: () => {
        throw new Error("should not read the gateway lease when zero-trust is off");
      },
    } as never;
    await expect(readExpertGatewayLeaseForEnvironment(
      explodingDb, "run-1", { expertZeroTrust: { enabled: false } },
    )).resolves.toBeNull();
    await expect(readExpertGatewayLeaseForEnvironment(explodingDb, "run-1", {})).resolves.toBeNull();
  });

  it("reads the lease when the environment enables zero-trust", async () => {
    const db = fakeDb([{
      contextSnapshot: {
        expertGatewayProxySessionToken: "session-token-1",
        expertGatewayRunGeneration: 2,
      },
    }]);
    await expect(readExpertGatewayLeaseForEnvironment(
      db, "run-1", { expertZeroTrust: { enabled: true, gatewayProxyUrl: "http://proxy.test" } },
    )).resolves.toEqual({ sessionToken: "session-token-1", runGeneration: 2 });

    await expect(readExpertGatewayLeaseForEnvironment(
      fakeDb([{ contextSnapshot: { prompt: "hi" } }]), "run-1", { expertZeroTrust: { enabled: true } },
    )).resolves.toBeNull();
  });
});
