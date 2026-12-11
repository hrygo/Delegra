import { IsomorphicFetchHttpLibrary, type ConfigurationOptions, type V1Pod } from "@kubernetes/client-node";
import { setTimeout as delay } from "node:timers/promises";
import type { PluginEnvironmentTerminationReceipt } from "@paperclipai/plugin-sdk";
import type { KubeClients } from "./kube-client.js";
import { isKubeNotFoundError } from "./lease-lifecycle.js";
import {
  SANDBOX_CLAIMS_PLURAL,
  SANDBOX_EXTENSIONS_GROUP,
  SANDBOX_EXTENSIONS_VERSION,
} from "./sandbox-claim-orchestrator.js";
import { extractSandboxVersion, type SandboxCrApiVersion } from "./sandbox-cr-orchestrator.js";

export interface LeaseTerminationInput {
  namespace: string;
  providerLeaseId: string;
  backend: "sandbox-cr" | "job";
  sandboxApiVersion?: SandboxCrApiVersion;
  podName: string | null;
  sandboxClaimName: string | null;
  timeoutMs?: number;
  pollMs?: number;
}

export class LeaseTerminationUnconfirmedError extends Error {
  constructor(input: LeaseTerminationInput) {
    super(`kubernetes_termination_unconfirmed: ${input.namespace}/${input.providerLeaseId}`);
    this.name = "LeaseTerminationUnconfirmedError";
  }
}

async function exists(read: () => Promise<unknown>): Promise<boolean> {
  try {
    await read();
    return true;
  } catch (error) {
    if (isKubeNotFoundError(error)) return false;
    throw error;
  }
}

function belongsToLease(pod: V1Pod, input: LeaseTerminationInput): boolean {
  const metadata = pod.metadata;
  const label = input.backend === "job" ? "job-name" : "agents.x-k8s.io/sandbox-name";
  const kind = input.backend === "job" ? "Job" : "Sandbox";
  return Boolean(
    (input.podName && metadata?.name === input.podName)
    || metadata?.labels?.[label] === input.providerLeaseId
    || metadata?.ownerReferences?.some(owner => owner.kind === kind && owner.name === input.providerLeaseId),
  );
}

/**
 * A bounded confirmation for one active teardown, not an idle maintenance loop.
 * Foreground DELETE acknowledgement alone is insufficient: both the producer
 * (Claim / Sandbox / Job) and every associated Pod must be absent. No force
 * deletion is performed. This relies on normal Kubernetes graceful deletion;
 * an externally force-deleted Pod on an unfenced node is not execution proof.
 */
export async function confirmLeaseTermination(
  clients: KubeClients,
  input: LeaseTerminationInput,
): Promise<PluginEnvironmentTerminationReceipt> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 20_000);
  const transport = new IsomorphicFetchHttpLibrary();
  // The generated client accepts a transport per request. Keep its auth/TLS
  // request context, but abort the actual HTTP I/O at the operation deadline.
  const options: ConfigurationOptions = {
    httpApi: { send(request) { request.setSignal(controller.signal); return transport.send(request); } },
  };
  try {
    while (!controller.signal.aborted) {
      const [workloadExists, claimExists, namedPodExists] = await Promise.all([
        exists(() => input.backend === "job"
          ? clients.batch.readNamespacedJob({ namespace: input.namespace, name: input.providerLeaseId }, options)
          : clients.custom.getNamespacedCustomObject({
            group: "agents.x-k8s.io", version: extractSandboxVersion(input.sandboxApiVersion),
            namespace: input.namespace, plural: "sandboxes", name: input.providerLeaseId,
          }, options)),
        input.sandboxClaimName ? exists(() => clients.custom.getNamespacedCustomObject({
          group: SANDBOX_EXTENSIONS_GROUP, version: SANDBOX_EXTENSIONS_VERSION, namespace: input.namespace,
          plural: SANDBOX_CLAIMS_PLURAL, name: input.sandboxClaimName!,
        }, options)) : false,
        input.podName ? exists(() => clients.core.readNamespacedPod({
          namespace: input.namespace, name: input.podName!,
        }, options)) : false,
      ]);
      let associatedPodExists = namedPodExists;
      let next: string | undefined;
      if (!workloadExists && !claimExists && !associatedPodExists) {
        do {
          // Owner references also find warm-pool Pods without per-run labels and
          // Job retries that are not the single Pod remembered in lease metadata.
          const page = await clients.core.listNamespacedPod({
            namespace: input.namespace, limit: 200, _continue: next,
          }, options);
          if (!Array.isArray(page.items)) throw new Error("kubernetes_termination_observation_invalid");
          associatedPodExists ||= page.items.some(pod => belongsToLease(pod, input));
          next = page.metadata?._continue;
        } while (next && !associatedPodExists && !controller.signal.aborted);
      }
      if (!controller.signal.aborted && !workloadExists && !claimExists && !associatedPodExists) {
        return { providerLeaseId: input.providerLeaseId, state: "destroyed" };
      }
      await delay(input.pollMs ?? 500, undefined, { signal: controller.signal });
    }
    throw new LeaseTerminationUnconfirmedError(input);
  } catch (error) {
    if (controller.signal.aborted) throw new LeaseTerminationUnconfirmedError(input);
    throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
