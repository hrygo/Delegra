import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { expect, it, vi } from "vitest";
import { authAccounts, authUsers, companies, companyMemberships, createDb, principalPermissionGrants } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  ACCESS_TOKEN_TYPE, createProductionEmployeeTokenExchangeService, TOKEN_EXCHANGE_GRANT_TYPE,
} from "../services/employee-token-exchange.js";

it("provisions once for parallel signed exchanges, rejecting collisions and wrong companies", async () => {
  const database = await startEmbeddedPostgresTestDatabase("employee-enrollment-", { localOnly: true });
  const db = createDb(database.connectionString);
  try {
    const orgId = randomUUID();
    await db.insert(companies).values({ id: orgId, name: "Delegra", issuePrefix: "DEL" });
    const issuer = "https://iam.example.test";
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const options = {
      instanceId: "pilot",
      env: {
        DELEGRA_IAM_ALLOWED_ISSUERS: issuer,
        DELEGRA_IAM_EXPECTED_AUDIENCE: "desktop",
        DELEGRA_IAM_JWKS_JSON: JSON.stringify({ keys: [publicKey.export({ format: "jwk" })] }),
        DELEGRA_EMPLOYEE_TOKEN_SECRET: randomUUID(),
        DELEGRA_IAM_PROVISION_ISSUER: issuer,
        DELEGRA_IAM_PROVISION_ORG_ID: orgId,
        DELEGRA_IAM_WORK_NO_CLAIM: "workNo",
      },
    };
    const service = createProductionEmployeeTokenExchangeService(db, options);
    function exchange(sub: string, workNo?: string, org = orgId) {
      const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const payload = encode({
        iss: issuer, sub, workNo, name: "李明", aud: "desktop", exp: Math.floor(Date.now() / 1000) + 600,
      });
      const data = encode({ alg: "RS256" }) + "." + payload;
      return service.exchangeToken({
        grant_type: TOKEN_EXCHANGE_GRANT_TYPE, subject_token_type: ACCESS_TOKEN_TYPE,
        subject_token: data + "." + sign("sha256", Buffer.from(data), privateKey).toString("base64url"),
        audience: "pilot", resource: "https://pilot.example.test/api/v1/employee", org_id: org,
      });
    }
    await expect(exchange("wrong", "00123", randomUUID())).rejects.toMatchObject({ code: "EXPERT_ORG_FORBIDDEN" });
    await expect(exchange("missing")).rejects.toMatchObject({ code: "EXPERT_ORG_FORBIDDEN" });
    await Promise.all(Array.from({ length: 5 }, () => exchange("opaque", "00123")));
    await expect(exchange("different", "00123")).rejects.toMatchObject({ code: "EXPERT_ORG_FORBIDDEN" });
    expect(await db.select().from(authUsers)).toMatchObject([
      { name: "李明", email: "00123@delegra.com", emailVerified: false },
    ]);
    expect(await db.select().from(authAccounts)).toMatchObject([{ issuer, accountId: "opaque" }]);
    expect(await db.select().from(companyMemberships)).toMatchObject([{ companyId: orgId, membershipRole: "viewer" }]);
    expect(await db.select().from(principalPermissionGrants)).toMatchObject([{ permissionKey: "agents:invoke" }]);
    const enabled = createProductionEmployeeTokenExchangeService(db, {
      ...options,
      env: {
        DELEGRA_IAM_PROVISION_ISSUER: issuer, DELEGRA_IAM_ALLOWED_ISSUERS: issuer,
        DELEGRA_EMPLOYEE_TOKEN_SECRET: randomUUID(), DELEGRA_IAM_PROVISION_ORG_ID: orgId,
        DELEGRA_IAM_USERINFO_URL: "http://localhost/userinfo",
      },
    });
    const request = { issuer, name: "Pilot", workNo: "00987", subject_token: "opaque", grant_type: "employee_profile" };
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
      sub: "different-sub", employeeNumber: request.workNo, displayName: request.name,
    }));
    await expect(enabled.exchangeToken({ ...request, name: "Wrong" })).rejects.toMatchObject({ code: "EXPERT_AUTH_INVALID" });
    expect(await db.select().from(authUsers)).toHaveLength(1);
    const [ticket] = await Promise.all(Array.from({ length: 4 }, () => enabled.exchangeToken(request)));
    const identity = await enabled.verifyCredential(ticket!.access_token);
    expect(identity).toMatchObject({ orgId, subject: "00987", issuer, activeOrgIds: [orgId] });
    request.name = "Renamed";
    const next = await enabled.exchangeToken(request);
    expect((await enabled.verifyCredential(next.access_token))?.principalId).toEqual(identity?.principalId);
    const sso = "http://iam.example.test/oidc";
    const env = { DELEGRA_SSO_ISSUER: sso, DELEGRA_COMPANY_ID: orgId, DELEGRA_EMPLOYEE_TOKEN_SECRET: randomUUID(),
      DELEGRA_IAM_USERINFO_URL: "https://stale.example.test", DELEGRA_IAM_PROVISION_ORG_ID: randomUUID() };
    const singleCompany = createProductionEmployeeTokenExchangeService(db, { ...options, env });
    const minimal = { grant_type: "employee_profile", subject_token: "opaque" };
    const unconfigured = createProductionEmployeeTokenExchangeService(db, {
      ...options, env: { ...env, DELEGRA_COMPANY_ID: undefined, DELEGRA_NACOS_COMPANY_ID: orgId },
    });
    await expect(unconfigured.exchangeToken(minimal)).rejects.toMatchObject({ code: "EXPERT_AUTH_INVALID" });
    fetchMock.mockReset().mockImplementation(async (url, init) => {
      if (String(url) === sso + "/.well-known/openid-configuration" && !new Headers(init?.headers).has("Authorization")) {
        return Response.json({ issuer: sso, userinfo_endpoint: sso + "/dynamic" });
      }
      if (String(url) === sso + "/dynamic" && new Headers(init?.headers).get("Authorization") === "Bearer opaque") {
        return Response.json({ employeeNumber: "00018", displayName: "Employee", sub: "unrelated" });
      }
      return new Response(null, { status: 401 });
    });
    const result = await singleCompany.exchangeToken({ ...minimal, org_id: randomUUID(), scope: "admin" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.employee).toEqual({ issuer: sso, subject: "00018", orgId });
    expect(await singleCompany.verifyCredential(result.access_token)).toMatchObject(result.employee!);
    await expect(singleCompany.exchangeToken({ ...minimal, subject_token: "invalid" })).rejects.toMatchObject({ code: "EXPERT_AUTH_INVALID" });
    const users = await db.select().from(authUsers);
    expect(users).toHaveLength(3);
    expect(users.find(row => row.id === identity?.principalId)).toMatchObject({
      name: "Renamed", email: "00987@delegra.com", emailVerified: false,
    });
  } finally {
    vi.restoreAllMocks();
    await db.$client.end({ timeout: 1 });
    await database.cleanup();
  }
}, 120_000);
