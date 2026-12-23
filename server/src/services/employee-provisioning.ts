import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { authAccounts, authUsers, companies, companyMemberships, principalPermissionGrants, type Db } from "@paperclipai/db";

type ProvisioningConfig = { issuer: string; orgId: string; requireWorkNo?: boolean; userInfo?: boolean };
type RequestScope = {
  profile?: { name?: string; email?: string; workNo?: string };
  issuer: string;
  requestedOrgId?: string;
  claimOrgId?: string;
  exchange?: boolean;
};

export function verifiedEmployeeProfile(claims: Record<string, unknown>, workNoClaim?: string) {
  const name = [claims.name, claims.displayName].find(v => typeof v === "string" && v.trim());
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  return {
    name: typeof name === "string" && name.length <= 128 && !/\p{Cc}/u.test(name) ? name.trim() : undefined,
    workNo: workNoClaim && ["workNo", "work_no", "employeeNumber", "sub"].includes(workNoClaim)
      && typeof claims[workNoClaim] === "string" ? claims[workNoClaim] : undefined,
    email: claims.email_verified === true && email.length <= 254 && /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u.test(email)
      ? email : undefined,
  };
}

export function provisioningTarget(config: ProvisioningConfig | undefined, input: RequestScope) {
  if (!config || !input.exchange || input.issuer !== config.issuer || !config.orgId) return;
  if (input.requestedOrgId && input.requestedOrgId !== config.orgId) return;
  if (input.claimOrgId && input.claimOrgId !== config.orgId) return;
  return config.orgId;
}

export function resolveEmployeeAccess(
  rows: { companyId: string; membershipRole: string | null }[], orgId?: string,
) {
  return {
    activeOrgIds: rows.map(row => row.companyId),
    auditAuthorized: rows.some(row => row.companyId === orgId &&
      (row.membershipRole === "owner" || row.membershipRole === "audit")),
  };
}

export function createMembershipResolver(db: Db, config?: ProvisioningConfig) {
  return async (input: RequestScope & { subject: string }) => {
    const target = provisioningTarget(config, input);
    const lookup = async (conn: Pick<Db, "select">) => conn.select({ userId: authAccounts.userId })
      .from(authAccounts).where(and(eq(authAccounts.issuer, input.issuer),
        eq(authAccounts.accountId, input.subject))).limit(2);

    const accounts = target ? await db.transaction(async tx => {
      // Serialize first sign-ins across API replicas and re-read the binding after waiting.
      const digest = createHash("sha256").update(JSON.stringify([input.issuer, input.subject])).digest("hex");
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${digest}, 0))`);
      const rows = await lookup(tx);
      // An existing binding may have been removed from the company. Never re-enroll it.
      if (rows.length) {
        if (config?.userInfo && rows.length === 1 && input.profile?.name) {
          await tx.update(authUsers).set({ name: input.profile.name, updatedAt: new Date() })
            .where(and(eq(authUsers.id, rows[0]!.userId), sql`${authUsers.name} <> ${input.profile.name}`));
        }
        return rows;
      }
      const [company] = await tx.select({ id: companies.id }).from(companies)
        .where(and(eq(companies.id, target), eq(companies.status, "active"))).limit(1);
      if (!company) return [];
      const now = new Date();
      const userId = randomUUID();
      const workNo = config?.requireWorkNo ? input.profile?.workNo : undefined;
      // Only a verified IAM response may supply the employee number.
      if (config?.requireWorkNo && (typeof workNo !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(workNo))) return [];
      const verifiedEmail = input.profile?.email;
      let email = verifiedEmail ?? (workNo ? workNo.toLowerCase() + "@delegra.com" : digest + "@dsh.invalid");
      // An email address must never link a new IAM subject to an existing user.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${email}, 1))`);
      const [existing] = await tx.select({ id: authUsers.id }).from(authUsers)
        .where(sql`lower(${authUsers.email}) = ${email}`).limit(1);
      if (existing) {
        if (!config?.userInfo) return [];
        email = digest + "@dsh.invalid";
      }
      await tx.insert(authUsers).values({
        id: userId, name: input.profile?.name ?? workNo ?? input.subject,
        email, emailVerified: Boolean(verifiedEmail), createdAt: now, updatedAt: now,
      });
      await tx.insert(authAccounts).values({
        id: randomUUID(), userId, issuer: input.issuer, accountId: input.subject,
        providerId: "dsh:" + createHash("sha256").update(input.issuer).digest("hex"),
        createdAt: now, updatedAt: now,
      });
      await tx.insert(companyMemberships).values({
        companyId: company.id, principalType: "user", principalId: userId,
        membershipRole: "viewer", status: "active",
      });
      // Only grant on enrollment. Later exchanges must respect revocation.
      await tx.insert(principalPermissionGrants).values({
        companyId: company.id, principalType: "user", principalId: userId,
        permissionKey: "agents:invoke",
      });
      return [{ userId }];
    }) : await lookup(db);

    if (accounts.length > 1 || (config && !accounts.length)) return resolveEmployeeAccess([]);
    // Legacy installations without automatic enrollment still use subject-based memberships.
    const principalId = accounts[0]?.userId ?? input.subject;
    const rows = await db.select({
      companyId: companyMemberships.companyId, membershipRole: companyMemberships.membershipRole,
    }).from(companyMemberships).where(and(
      eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, principalId),
      eq(companyMemberships.status, "active"),
    ));
    return { ...resolveEmployeeAccess(rows, input.requestedOrgId), principalId };
  };
}
