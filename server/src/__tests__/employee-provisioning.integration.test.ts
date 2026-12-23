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
    const users = await db.select().from(authUsers);
    expect(users).toHaveLength(2);
    expect(users.find(row => row.id === identity?.principalId)).toMatchObject({
      name: "Renamed", email: "00987@delegra.com", emailVerified: false,
    });
  } finally {
    vi.restoreAllMocks();
    await db.$client.end({ timeout: 1 });
    await database.cleanup();
  }
}, 120_000);
