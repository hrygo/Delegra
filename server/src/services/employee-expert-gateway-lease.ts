import { and, eq } from "drizzle-orm";
import { agents, environments, type Db } from "@paperclipai/db";
import { expertZeroTrustEnabled } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import type {
  AcquireExpertGatewayLeaseInput,
  ExpertGatewayLeaseGrant,
} from "./employee-expert-runner-bridge.js";
import type { ExpertGatewayAuthorizationService } from "./native-runtime/expert-gateway-authorization.js";

/**
 * Zero-trust is an opt-in per-environment switch. The run's pinned environment
 * must be active and explicitly enable `expertZeroTrust`; absent/false means
 * the direct model path and no gateway lease.
 */
export async function isZeroTrustExpertEnvironment(
  db: Pick<Db, "select">,
  environmentId: string | null | undefined,
): Promise<boolean> {
  if (!environmentId) return false;
  const [environment] = await db
    .select({ config: environments.config })
    .from(environments)
    .where(and(eq(environments.id, environmentId), eq(environments.status, "active")))
    .limit(1);
  return Boolean(environment && expertZeroTrustEnabled(environment.config));
}

export function createExpertGatewayLeaseAcquirer(deps: {
  db: Db;
  /** True only when upstream gateway credentials are configured. */
  leaseEnabled: boolean;
  allowedModels: readonly string[];
  upstreamHeaders: Record<string, string>;
  issueLease: ExpertGatewayAuthorizationService["issueLease"];
}): (input: AcquireExpertGatewayLeaseInput) => Promise<ExpertGatewayLeaseGrant | null> {
  return async (input) => {
    if (!deps.leaseEnabled) return null;
    if (!(await isZeroTrustExpertEnvironment(deps.db, input.environmentId))) return null;
    let agentModel = "";
    try {
      const [agent] = await deps.db
        .select({ adapterConfig: agents.adapterConfig })
        .from(agents)
        .where(and(eq(agents.companyId, input.task.orgId), eq(agents.id, input.task.expertId)))
        .limit(1);
      const configured = agent?.adapterConfig.model ?? agent?.adapterConfig.modelId;
      if (typeof configured === "string" && configured.trim()) agentModel = configured.trim();
    } catch (error) {
      logger.warn(
        { err: error instanceof Error ? error.message : String(error), expertId: input.task.expertId },
        "failed to read expert model for gateway lease; falling back to wildcard model scope",
      );
    }
    const allowedModels = deps.allowedModels.length > 0
      ? [...deps.allowedModels]
      : agentModel ? [agentModel] : ["*"];
    const lease = await deps.issueLease({
      runId: input.runId,
      runGeneration: input.runGeneration,
      agentId: input.task.expertId,
      companyId: input.task.orgId,
      userId: input.task.responsibleUserId,
      allowedModels,
      wireApi: "responses",
      resolveUpstreamHeaders: () =>
        Object.keys(deps.upstreamHeaders).length > 0 ? deps.upstreamHeaders : null,
    });
    return { sessionToken: lease.sessionToken, leaseExpiresAt: lease.leaseExpiresAt };
  };
}
