import { afterEach, expect, it, vi } from "vitest";
import { verifyEmployeeProfile } from "../services/employee-userinfo.js";

const issuer = "http://iam.example.test/oidc";
const config = { issuer, orgId: "test", workNoClaim: "employeeNumber", nameClaim: "displayName",
  discovery: issuer + "/.well-known/openid-configuration", timeoutMs: 5000 };
const input = { subject_token: "opaque" };

afterEach(() => { vi.unstubAllGlobals(); });

it.each([
  { issuer: "http://different.test", userinfo_endpoint: issuer + "/user" },
  { issuer, userinfo_endpoint: "http://other.example.test/user" },
  { issuer, userinfo_endpoint: null },
])("rejects invalid Discovery before sending credentials", async (document) => {
  const request = vi.fn().mockResolvedValue(Response.json(document));
  vi.stubGlobal("fetch", request);
  await expect(verifyEmployeeProfile(config, input)).rejects.toMatchObject({ code: "EXPERT_DIRECTORY_UNAVAILABLE" });
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]![1].headers).toEqual({ Accept: "application/json" });
});

it.each([
  { employeeNumber: "0001", displayName: " " },
  { employeeNumber: 1, displayName: "Test" },
  { employeeNumber: "0001", displayName: "Test", iss: "other" },
])("requires both verified string fields and a matching issuer when present", async (body) => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ issuer, userinfo_endpoint: issuer + "/user" }))
    .mockResolvedValueOnce(Response.json(body));
  vi.stubGlobal("fetch", request);
  await expect(verifyEmployeeProfile(config, input)).rejects.toMatchObject({ code: "EXPERT_AUTH_INVALID" });
});
