import { expect, it } from "vitest";
import { authUsers, authAccounts, companies, companyMemberships, principalPermissionGrants, type Db } from "@paperclipai/db";
import { createMembershipResolver, verifiedEmployeeProfile } from "./employee-provisioning.js";

it("accepts only verified, valid email claims and trims display names", () => {
  const claims = { name: "  林清  ", email: "Lin@corp.example" };
  expect(verifiedEmployeeProfile({ ...claims, email_verified: true })).toEqual({ name: "林清", email: "lin@corp.example" });
  expect(verifiedEmployeeProfile({ ...claims, email_verified: "true" }).email).toBeUndefined();
  expect(verifiedEmployeeProfile({ ...claims, email: "invalid", email_verified: true }).email).toBeUndefined();
});
import { resolveEmployeeAccess, provisioningTarget } from "./employee-provisioning.js";

const org = "11111111-1111-4111-8111-111111111111";
const issuer = "https://iam.corp.example";
const config = { issuer, orgId: org };

function fixture() {
  const records = new Map<unknown, Record<string, unknown>[]>();
  records.set(companies, [{ id: org }]);
  const db = {
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
    execute: async () => undefined,
    select: () => ({ from: (table: unknown) => ({ where: () => {
      const rows = records.get(table) ?? [];
      return Object.assign([...rows], { limit: (n: number) => rows.slice(0, n) });
    } }) }),
    insert: (table: unknown) => ({ values: (row: Record<string, unknown>) => {
      records.set(table, [...(records.get(table) ?? []), row]);
    } }),
  };
  return { records, db: db as unknown as Db };
}

it("enrolls only a valid signed work number and never links by placeholder email", async () => {
  const { db, records } = fixture();
  const resolve = createMembershipResolver(db, { ...config, requireWorkNo: true });
  const request = { issuer, subject: "opaque", requestedOrgId: org, exchange: true };
  const claims = { sub: "opaque", displayName: "李明", employeeNumber: "00123", department: "ignored" };
  expect(verifiedEmployeeProfile(claims).workNo).toBeUndefined();
  expect(verifiedEmployeeProfile(claims, "department").workNo).toBeUndefined();
  expect(verifiedEmployeeProfile(claims, "sub").workNo).toBe("opaque");
  for (const workNo of [undefined, "", "a@b", "foo\n", "x".repeat(65)]) {
    await resolve({ ...request, profile: { workNo } });
  }
  expect(records.has(authUsers)).toBe(false);
  const profile = verifiedEmployeeProfile(claims, "employeeNumber");
  records.set(authUsers, [{ id: "other", email: "00123@delegra.com" }]);
  await resolve({ ...request, profile });
  expect(records.has(authAccounts)).toBe(false);
  records.delete(authUsers);
  await resolve({ ...request, profile });
  expect(records.get(authUsers)).toMatchObject([{ name: "李明", email: "00123@delegra.com", emailVerified: false }]);
  expect(records.get(authAccounts)).toMatchObject([{ issuer, accountId: "opaque" }]);
});

it("grants invocation only in the enrollment company and respects subsequent revocation", async () => {
  const { db, records } = fixture();
  const resolve = createMembershipResolver(db, config);
  const request = { issuer, subject: "sample-user", requestedOrgId: org, exchange: true };
  await resolve({ ...request, requestedOrgId: "other" });
  expect(records.has(principalPermissionGrants)).toBe(false);
  await resolve(request);
  const userId = records.get(authAccounts)?.[0]?.userId;
  expect(userId).toBeTruthy();
  expect(records.get(companyMemberships)).toMatchObject([{ companyId: org, principalId: userId, membershipRole: "viewer" }]);
  expect(records.get(principalPermissionGrants)).toEqual([
    { companyId: org, principalType: "user", principalId: userId, permissionKey: "agents:invoke" },
  ]);
  records.delete(principalPermissionGrants);
  await resolve(request);
  expect(records.has(principalPermissionGrants)).toBe(false);
});

it("only grants audit in the selected organization", () => {
  const memberships = [
    { companyId: org, membershipRole: "viewer" },
    { companyId: "other", membershipRole: "owner" },
  ];
  expect(resolveEmployeeAccess(memberships, org)).toEqual({ activeOrgIds: [org, "other"], auditAuthorized: false });
  expect(resolveEmployeeAccess(memberships, "other").auditAuthorized).toBe(true);
  expect(resolveEmployeeAccess(memberships).auditAuthorized).toBe(false);
});

it("requires a configured issuer and organization at exchange, never on token reads", () => {
  const identity = { issuer, requestedOrgId: org };
  expect(provisioningTarget(config, identity)).toBeUndefined();
  const exchange = { ...identity, exchange: true };
  expect(provisioningTarget(undefined, exchange)).toBeUndefined();
  expect(provisioningTarget(config, exchange)).toBe(org);
  expect(provisioningTarget(config, { ...exchange, issuer: "other" })).toBeUndefined();
  expect(provisioningTarget(config, { ...exchange, requestedOrgId: "other" })).toBeUndefined();
  expect(provisioningTarget(config, { ...exchange, claimOrgId: "other" })).toBeUndefined();
});
