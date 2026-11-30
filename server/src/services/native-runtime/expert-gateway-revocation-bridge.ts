import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import type {
  ExpertGatewayAuthorizationService,
  GatewayRevocationEvent,
  GatewayRevocationPublisher,
} from "./expert-gateway-authorization.js";

export const PROXY_PUSH_REVOCATIONS_PATH = "/internal/revocations";
export const DEFAULT_REVOCATION_PUSH_TIMEOUT_MS = 2_000;
export const DEFAULT_REVOCATION_DNS_TIMEOUT_MS = 1_000;

export interface GatewayProxyDnsLookupResult {
  address: string;
  family: number;
}

export type GatewayProxyDnsLookup = (
  hostname: string,
  options: { all: true; verbatim?: boolean },
) => Promise<GatewayProxyDnsLookupResult[]>;

export interface ResolvedRevocationTarget {
  baseUrl: string;
  hostHeader?: string;
}

export interface HttpGatewayRevocationPublisherOptions {
  proxyBaseUrls: readonly string[];
  internalToken: string;
  timeoutMs?: number;
  dnsFanout?: boolean;
  dnsTimeoutMs?: number;
  dnsLookupImpl?: GatewayProxyDnsLookup;
  fetchImpl?: typeof fetch;
  onError?: (proxyUrl: string, error: unknown) => void;
}

/**
 * Parses comma-separated `DELEGRA_GATEWAY_PROXY_URLS` (or single
 * `DELEGRA_GATEWAY_PROXY_URL`) into deduplicated http(s) base URLs.
 */
export function parseGatewayProxyRevocationUrls(
  env: Record<string, string | undefined>,
): string[] {
  const raw = env.DELEGRA_GATEWAY_PROXY_URLS ?? env.DELEGRA_GATEWAY_PROXY_URL ?? "";
  const seen = new Set<string>();
  const urls: string[] = [];

  for (const part of raw.split(",")) {
    const trimmed = part.trim().replace(/\/+$/, "");
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        urls.push(trimmed);
      }
    } catch {
      // Ignore malformed entries rather than crashing control-plane startup.
    }
  }

  return urls;
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

function formatHostForUrl(address: string): string {
  return address.includes(":") && !address.startsWith("[") ? `[${address}]` : address;
}

async function lookupWithTimeout(
  hostname: string,
  lookupImpl: GatewayProxyDnsLookup,
  timeoutMs: number,
): Promise<GatewayProxyDnsLookupResult[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookupImpl(hostname, { all: true, verbatim: true }),
      new Promise<GatewayProxyDnsLookupResult[]>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`DNS lookup timed out for ${hostname}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Expands HTTP proxy base URLs via DNS A/AAAA lookup so Kubernetes Headless
 * Services (e.g. `delegra-gateway-proxy-headless.paperclip.svc:8443`) fan out
 * revocations to every ready replica Pod IP. HTTPS URLs and literal IPs are
 * preserved verbatim to avoid breaking TLS SAN verification; DNS lookup errors
 * gracefully fall back to the original base URL.
 */
export async function expandGatewayProxyRevocationTargets(
  proxyBaseUrls: readonly string[],
  options: {
    dnsFanout?: boolean;
    dnsTimeoutMs?: number;
    dnsLookupImpl?: GatewayProxyDnsLookup;
  } = {},
): Promise<ResolvedRevocationTarget[]> {
  const dnsFanout = options.dnsFanout ?? true;
  const dnsTimeoutMs = options.dnsTimeoutMs ?? DEFAULT_REVOCATION_DNS_TIMEOUT_MS;
  const lookupImpl = options.dnsLookupImpl ?? dnsLookup;
  const resolved: ResolvedRevocationTarget[] = [];
  const seen = new Set<string>();

  const pushUnique = (target: ResolvedRevocationTarget) => {
    if (seen.has(target.baseUrl)) return;
    seen.add(target.baseUrl);
    resolved.push(target);
  };

  await Promise.all(
    proxyBaseUrls.map(async (rawBaseUrl) => {
      const baseUrl = rawBaseUrl.trim().replace(/\/+$/, "");
      if (!baseUrl) return;

      if (!dnsFanout) {
        pushUnique({ baseUrl });
        return;
      }

      let parsed: URL;
      try {
        parsed = new URL(baseUrl);
      } catch {
        pushUnique({ baseUrl });
        return;
      }

      const bareHostname = stripIpv6Brackets(parsed.hostname);
      if (parsed.protocol !== "http:" || !bareHostname || isIP(bareHostname) !== 0) {
        pushUnique({ baseUrl });
        return;
      }

      try {
        const records = await lookupWithTimeout(bareHostname, lookupImpl, dnsTimeoutMs);
        const addresses = Array.from(
          new Set(records.map((record) => record.address.trim()).filter((addr) => addr.length > 0)),
        );
        if (addresses.length === 0) {
          pushUnique({ baseUrl });
          return;
        }

        const basePath = parsed.pathname.replace(/\/+$/, "");
        const portSuffix = parsed.port ? `:${parsed.port}` : "";
        for (const address of addresses) {
          const replicaBaseUrl = `${parsed.protocol}//${formatHostForUrl(address)}${portSuffix}${basePath}`;
          pushUnique({ baseUrl: replicaBaseUrl, hostHeader: parsed.host });
        }
      } catch {
        pushUnique({ baseUrl });
      }
    }),
  );

  return resolved;
}

/**
 * Creates a best-effort HTTP fan-out `GatewayRevocationPublisher` that pushes
 * `run_revoked` events directly to every ready `delegra-gateway-proxy` replica
 * (`POST /internal/revocations`) for `<100ms` stream termination. When pointing
 * at a Kubernetes Headless Service over HTTP, DNS A/AAAA records are resolved on
 * each publish so HPA scale-up/scale-down replicas are discovered dynamically.
 */
export function createHttpGatewayRevocationPublisher(
  options: HttpGatewayRevocationPublisherOptions,
): GatewayRevocationPublisher {
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REVOCATION_PUSH_TIMEOUT_MS;
  const dnsFanout = options.dnsFanout ?? true;
  const dnsTimeoutMs = options.dnsTimeoutMs ?? Math.min(timeoutMs, DEFAULT_REVOCATION_DNS_TIMEOUT_MS);
  const dnsLookupImpl = options.dnsLookupImpl ?? dnsLookup;
  const configuredTargets = options.proxyBaseUrls
    .map((u) => u.trim().replace(/\/+$/, ""))
    .filter((u) => u.length > 0);
  const internalToken = options.internalToken.trim();

  return {
    async publish(event: GatewayRevocationEvent): Promise<void> {
      if (
        event.type !== "run_revoked" ||
        !event.runId ||
        configuredTargets.length === 0 ||
        !internalToken
      ) {
        return;
      }

      const targets = await expandGatewayProxyRevocationTargets(configuredTargets, {
        dnsFanout,
        dnsTimeoutMs,
        dnsLookupImpl,
      });

      const payload = JSON.stringify({
        runId: event.runId,
        ...(event.runGeneration !== undefined ? { runGeneration: event.runGeneration } : {}),
        reason: event.reason,
        revokedAt: event.revokedAt,
      });

      await Promise.allSettled(
        targets.map(async (target) => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const headers: Record<string, string> = {
              "Content-Type": "application/json",
              Authorization: `Bearer ${internalToken}`,
            };
            if (target.hostHeader) {
              headers.Host = target.hostHeader;
            }
            const res = await fetchFn(`${target.baseUrl}${PROXY_PUSH_REVOCATIONS_PATH}`, {
              method: "POST",
              headers,
              body: payload,
              signal: controller.signal,
            });
            if (!res.ok) {
              options.onError?.(target.baseUrl, new Error(`HTTP ${res.status}`));
            }
          } catch (err) {
            options.onError?.(target.baseUrl, err);
          } finally {
            clearTimeout(timer);
          }
        }),
      );
    },
  };
}

/**
 * Builds an HTTP revocation publisher from process environment variables when
 * both proxy URL(s) and `DELEGRA_GATEWAY_INTERNAL_TOKEN` are configured.
 */
export function createEnvGatewayRevocationPublisher(
  env: Record<string, string | undefined>,
  deps: {
    dnsFanout?: boolean;
    dnsLookupImpl?: GatewayProxyDnsLookup;
    fetchImpl?: typeof fetch;
    onError?: (proxyUrl: string, error: unknown) => void;
  } = {},
): GatewayRevocationPublisher | undefined {
  const proxyBaseUrls = parseGatewayProxyRevocationUrls(env);
  const internalToken = env.DELEGRA_GATEWAY_INTERNAL_TOKEN?.trim() ?? "";
  if (proxyBaseUrls.length === 0 || !internalToken) {
    return undefined;
  }
  const envDnsFanout = env.DELEGRA_GATEWAY_PROXY_DNS_FANOUT?.trim().toLowerCase();
  const dnsFanout =
    deps.dnsFanout ?? (envDnsFanout === "false" || envDnsFanout === "0" ? false : true);
  return createHttpGatewayRevocationPublisher({
    proxyBaseUrls,
    internalToken,
    dnsFanout,
    dnsLookupImpl: deps.dnsLookupImpl,
    fetchImpl: deps.fetchImpl,
    onError: deps.onError,
  });
}

let activeExpertGatewayAuthzService: ExpertGatewayAuthorizationService | null = null;

/**
 * Registers the active control-plane `ExpertGatewayAuthorizationService` so
 * run-cancellation and user-revocation paths can terminate in-flight proxy
 * streams without introducing circular module dependencies.
 */
export function registerExpertGatewayAuthzService(
  service: ExpertGatewayAuthorizationService,
): () => void {
  activeExpertGatewayAuthzService = service;
  return () => {
    if (activeExpertGatewayAuthzService === service) {
      activeExpertGatewayAuthzService = null;
    }
  };
}

export function getActiveExpertGatewayAuthzService(): ExpertGatewayAuthorizationService | null {
  return activeExpertGatewayAuthzService;
}

/**
 * Safe lifecycle hook for revoking a run's expert gateway lease (no-op if no
 * authorization service is registered in this process).
 */
export async function revokeExpertGatewayRun(
  runId: string,
  reason: "cancelled" | "auth_revoked" | "budget_exhausted" | "expired" = "cancelled",
): Promise<boolean> {
  if (!activeExpertGatewayAuthzService || !runId.trim()) return false;
  try {
    return await activeExpertGatewayAuthzService.revokeRun(runId.trim(), reason);
  } catch {
    return false;
  }
}

/**
 * Safe lifecycle hook for revoking all active expert gateway leases for a user
 * (no-op if no authorization service is registered in this process).
 */
export async function revokeExpertGatewayUser(
  companyId: string,
  userId: string,
  reason: "auth_revoked" | "budget_exhausted" = "auth_revoked",
): Promise<number> {
  if (!activeExpertGatewayAuthzService || !companyId.trim() || !userId.trim()) return 0;
  try {
    return await activeExpertGatewayAuthzService.revokeUser(companyId.trim(), userId.trim(), reason);
  } catch {
    return 0;
  }
}
