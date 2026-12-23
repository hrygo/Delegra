import { afterEach, expect, it, vi } from "vitest";
import { verifyEmployeeProfile } from "./employee-userinfo.js";

const issuer = "http://iam.example.test";
const config = {
  issuer, discovery: issuer + "/discovery", orgId: "test", timeoutMs: 1000,
  workNoClaim: "employeeNumber", nameClaim: "displayName",
};
const request = { issuer, workNo: "00123", name: "Test", subject_token: "fixture" };

afterEach(() => { vi.restoreAllMocks(); });

it("discovers UserInfo without credentials and preserves the verified employee number", async () => {
  const fetcher = vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ issuer, userinfo_endpoint: issuer + "/profile" }))
    .mockResolvedValueOnce(Response.json({ employeeNumber: "00123", displayName: "Test" }));
  await expect(verifyEmployeeProfile(config, request)).resolves.toEqual({ workNo: "00123", name: "Test" });
  expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).has("authorization")).toBe(false);
  expect(fetcher.mock.calls[1]?.[1]).toMatchObject({
    method: "GET", redirect: "error", headers: { Authorization: "Bearer fixture" },
  });
});

it("stops before transmitting credentials when discovery returns a foreign origin", async () => {
  const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({ issuer, userinfo_endpoint: "https://other.example.test/profile" }),
  );
  await expect(verifyEmployeeProfile(config, request)).rejects.toMatchObject({ code: "EXPERT_DIRECTORY_UNAVAILABLE" });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("rejects mismatched employee numbers and distinguishes rejected credentials from outages", async () => {
  const pinned = { ...config, endpoint: issuer + "/profile" };
  vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ employeeNumber: "123", displayName: request.name }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  for (const code of ["EXPERT_AUTH_INVALID", "EXPERT_AUTH_INVALID", "EXPERT_DIRECTORY_UNAVAILABLE"]) {
    await expect(verifyEmployeeProfile(pinned, request)).rejects.toMatchObject({ code });
  }
});
