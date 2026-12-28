import { z } from "zod";
import { adapterRegistrySchema } from "./adapter-registry.js";
import { KNOWN_ADAPTER_TYPES } from "./adapter-defaults.js";
import type { ExpertResourceProfileName } from "./sandbox-cr-builder.js";
import type { DataClassificationLevel } from "./capacity-admission.js";

const cidrRegex = /^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/;
export const storageClassNameSchema = z.string().trim().min(1).max(253)
  .regex(/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*$/);

export const kubernetesProviderConfigSchema = z
  .object({
    inCluster: z.boolean().default(false),
    expertWorkspace: z.boolean().optional(),
    reuseLease: z.boolean().optional(),
    image: z.string().optional(),
    kubeconfig: z.string().optional(),

    namespacePrefix: z.string().regex(/^[a-z0-9-]{0,32}$/).default("paperclip-"),
    companySlug: z.string().regex(/^[a-z0-9-]{1,32}$/).optional(),
    workspaceStorageClassName: storageClassNameSchema.optional(),
    workspaceSizeLimit: z.string().regex(/^[1-9]\d*Gi$/).optional(),

    imageRegistry: z.string().url().optional(),
    imageAllowList: z.array(z.string()).default([]),
    imagePullSecrets: z.array(z.string()).default([]),
    requireImmutableDigest: z.boolean().default(false),

    egressAllowFqdns: z.array(z.string()).default([]),
    egressAllowCidrs: z.array(z.string().regex(cidrRegex, "Invalid CIDR")).default([]),
    egressMode: z.enum(["cilium", "standard"]).default("standard"),

    defaultResources: z
      .object({
        requests: z.object({ cpu: z.string(), memory: z.string() }).partial().optional(),
        limits: z.object({ cpu: z.string(), memory: z.string() }).partial().optional(),
      })
      .optional(),

    nodeArch: z.enum(["arm64", "amd64", "any"]).default("any"),
    priorityClassName: z.string().min(1).nullish().transform(value => value ?? undefined),
    runtimeClassName: z.string().optional(),
    sandboxApiVersion: z
      .enum(["agents.x-k8s.io/v1alpha1", "agents.x-k8s.io/v1beta1"])
      .default("agents.x-k8s.io/v1alpha1"),
    warmPool: z
      .object({
        enabled: z.boolean().default(false),
        warmPoolName: z.string().min(1).optional(),
        templateName: z.string().min(1).optional(),
        claimTimeoutMs: z.number().int().positive().default(15_000),
        defaultTtlSeconds: z.number().int().positive().default(3600),
        sameSessionIdleTtlSeconds: z.number().int().min(60).max(600).default(240),
      })
      .optional(),
    expertZeroTrust: z
      .object({
        enabled: z.boolean().default(false),
        gatewayProxyUrl: z.string().trim().optional(),
        gatewayProxyNamespace: z.string().min(1).default("paperclip"),
        gatewayProxyPort: z.number().int().positive().default(8443),
        leaseTokenPath: z.string().min(1).default("/run/delegra-auth/lease-token"),
      })
      .superRefine((zeroTrust, ctx) => {
        if (!zeroTrust.enabled) return;
        const url = zeroTrust.gatewayProxyUrl?.trim() ?? "";
        if (!/^https?:\/\//.test(url) || !URL.canParse(url)) {
          ctx.addIssue({
            code: "custom",
            message: "expertZeroTrust.enabled requires expertZeroTrust.gatewayProxyUrl to be a valid HTTP or HTTPS URL.",
            path: ["gatewayProxyUrl"],
          });
        }
      })
      .optional(),
    capacityAdmission: z
      .object({
        enabled: z.boolean().default(false),
        quotaName: z.string().min(1).default("paperclip-quota"),
        maxClusterPendingPods: z.number().int().positive().default(10),
      })
      .optional(),
    serviceAccountAnnotations: z.record(z.string(), z.string()).default({}),

    jobTtlSecondsAfterFinished: z.number().int().nonnegative().default(900),
    podActivityDeadlineSec: z.number().int().positive().default(3600),

    /**
     * The adapter type that Jobs in this environment will run.
     * Each Kubernetes environment is bound to one adapter; create multiple
     * environments for different adapters.
     * Defaults to `"claude_local"`.
     */
    adapterType: z
      .string()
      .default("claude_local")
      .refine((v) => KNOWN_ADAPTER_TYPES.has(v), {
        message: "adapterType must be one of the known adapter types",
      }),

    /**
     * Optional declarative adapter registry. When present it is authoritative
     * for runtime image / envKeys / allowFqdns / probe / defaultEnv resolution
     * (replace semantics). Absent = built-in defaults.
     */
    adapters: adapterRegistrySchema.optional(),

    /**
     * The sandbox backend to use.
     *
     * - `"sandbox-cr"` (default, alpha/beta) — uses the kubernetes-sigs/agent-sandbox
     *   Sandbox CRD (agents.x-k8s.io/v1alpha1 or v1beta1). Creates a long-lived
     *   pod that paperclip-server can exec into for multi-command adapter-install
     *   workflows. Requires the agent-sandbox controller to be installed in the
     *   cluster.
     *
     * - `"job"` — uses batch/v1 Job (stable fallback). One-shot entrypoint; does
     *   NOT support multi-command exec. Use this for clusters without agent-sandbox
     *   installed, or when you need stable (non-alpha) k8s APIs.
     */
    backend: z.enum(["sandbox-cr", "job"]).default("sandbox-cr"),
  })
  .refine(
    (cfg) => cfg.inCluster || cfg.kubeconfig,
    {
      message:
        "kubernetes provider requires one of `inCluster` or `kubeconfig`",
    },
  );

export type KubernetesProviderConfig = z.infer<typeof kubernetesProviderConfigSchema>;

export function parseKubernetesProviderConfig(input: unknown): KubernetesProviderConfig {
  return kubernetesProviderConfigSchema.parse(input);
}

export type DigestVerificationStatus =
  | "exact_index_match"
  | "exact_platform_match"
  | "cri_config_id_only"
  | "mismatch";

export interface KubernetesRuntimeEvidence {
  nodeName: string | null;
  containerImageId: string | null;
  digestVerification: DigestVerificationStatus | null;
}

export interface KubernetesLeaseMetadata {
  namespace: string;
  /** Name of the workload resource (Job name for job backend, Sandbox CR name for sandbox-cr backend). */
  jobName: string;
  podName: string | null;
  secretName: string;
  phase: "Pending" | "Running" | "Succeeded" | "Failed";
  /** Which backend provisioned this lease. */
  backend: "sandbox-cr" | "job";
  sandboxApiVersion?: "agents.x-k8s.io/v1alpha1" | "agents.x-k8s.io/v1beta1";
  scopedNetworkPolicyName: string | null;
  scopedNetworkEgress: {
    allowFqdns: string[];
    allowCidrs: string[];
  };
  resolvedImage?: string;
  resolvedImageDigest?: string | null;
  expectedPlatformDigest?: string | null;
  resourceProfile?: ExpertResourceProfileName;
  nodeArch?: "arm64" | "amd64" | "any";
  remoteCwd?: string;
  priorityClassName?: string | null;
  sandboxClaimName?: string | null;
  poolHit?: boolean;
  zeroTrustMode?: boolean;
  dataClassification?: DataClassificationLevel;
  runtimeEvidence?: KubernetesRuntimeEvidence;
  /**
   * True when this lease's backend has NO data channel for the native file-sync
   * transport. Native sync streams over a pod exec, which only the `sandbox-cr`
   * backend exposes; the `job` backend carries no exec path, so its sync hook
   * rejects immediately. The server's per-lease sync-capability gate honors this
   * opt-out so a job lease keeps the byte-identical base64 fallback instead of
   * being routed to a native hook that would only error. Absent/false ⇒ native
   * sync may be used when the worker advertises the verbs.
   */
  nativeFileSyncUnsupported?: boolean;
}
