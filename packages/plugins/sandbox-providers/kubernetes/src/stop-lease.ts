import { setTimeout as delay } from "node:timers/promises";
import type { V1ObjectMeta, V1Pod } from "@kubernetes/client-node";
import type { PluginEnvironmentTerminationReceipt } from "@paperclipai/plugin-sdk";
import type { KubeClients } from "./kube-client.js";
import { isKubeNotFoundError } from "./lease-lifecycle.js";
import { confirmLeaseTermination } from "./lease-termination.js";
import { extractSandboxVersion, type SandboxCrApiVersion } from "./sandbox-cr-orchestrator.js";

interface StateInput {
  namespace: string;
  providerLeaseId: string;
  companyId: string;
  runId: string;
  podName: string | null;
  sandboxApiVersion: SandboxCrApiVersion;
  timeoutMs?: number;
  pollMs?: number;
}

interface Sandbox {
  metadata: V1ObjectMeta;
  spec: {
    replicas?: number;
    operatingMode?: string;
    volumeClaimTemplates?: { metadata?: { name?: string } }[];
    podTemplate?: { spec?: { volumes?: {name?: string}[] } };
  };
}

async function podsForSandbox(clients: KubeClients, input: StateInput, uid: string) {
  const pods: V1Pod[] = [];
  let cursor: string | undefined;
  do {
    const page = await clients.core.listNamespacedPod({namespace: input.namespace, limit: 200, _continue: cursor});
    for (const pod of page.items) {
      const meta = pod.metadata;
      const owned = meta?.ownerReferences?.some(o => o.kind === "Sandbox" && o.uid === uid);
      if (owned) pods.push(pod);
      else if (meta?.name === input.podName || meta?.name === input.providerLeaseId ||
        meta?.labels?.["agents.x-k8s.io/sandbox-name"] === input.providerLeaseId) {
        throw new Error("Kubernetes sandbox pod ownership changed");
      }
    }
    cursor = page.metadata?._continue;
  } while (cursor);
  return pods;
}

export async function changeSandboxState(
  clients: KubeClients, input: StateInput, action: "stop" | "resume",
): Promise<PluginEnvironmentTerminationReceipt | undefined> {
  const {namespace, providerLeaseId: name} = input;
  const version = extractSandboxVersion(input.sandboxApiVersion);
  const target = {group: "agents.x-k8s.io", version, namespace, plural: "sandboxes", name};
  const deadline = Date.now() + (input.timeoutMs ?? 20000);
  const stop = action === "stop";
  const desired = version === "v1beta1"
    ? {operatingMode: stop ? "Suspended" : "Running"} : {replicas: stop ? 0 : 1};
  const matches = (s: Sandbox) => version === "v1beta1"
    ? s.spec.operatingMode === desired.operatingMode : s.spec.replicas === desired.replicas;
  let uid: string | undefined;
  let claimName: string | undefined;
  let claimUid: string | undefined;
  let requested = false;
  do {
    let sandbox: Sandbox;
    try {
      sandbox = await clients.custom.getNamespacedCustomObject(target) as Sandbox;
    } catch (error) {
      if (!isKubeNotFoundError(error)) throw error;
      if (!stop) return undefined;
      return confirmLeaseTermination(clients, {...input, backend:"sandbox-cr", sandboxClaimName:null});
    }
    const m = sandbox.metadata;
    if (!m.uid || !m.resourceVersion || m.name !== name || m.deletionTimestamp || m.ownerReferences?.length ||
        (uid && uid !== m.uid) || m.labels?.["paperclip.io/company-id"] !== input.companyId ||
        m.labels?.["paperclip.io/managed-by"] !== "paperclip-k8s-plugin" ||
        !input.runId || m.labels?.["paperclip.io/run-id"] !== input.runId) {
      throw new Error("Kubernetes sandbox ownership mismatch");
    }
    uid = m.uid;
    if (!sandbox.spec.volumeClaimTemplates?.some(v => v.metadata?.name === "workspace") ||
        sandbox.spec.podTemplate?.spec?.volumes?.some(v => v.name === "workspace")) {
      throw new Error("Cannot suspend an ephemeral workspace without losing files");
    }
    const pods = await podsForSandbox(clients, input, uid);
    for (const pod of pods) {
      const mounted = pod.spec?.volumes?.find(v => v.name === "workspace")?.persistentVolumeClaim?.claimName;
      if (!mounted || (claimName && claimName !== mounted)) throw new Error("Workspace claim mismatch");
      claimName = mounted;
    }
    // On restart there may no longer be a Pod to supply the claim name.
    if (!claimName) {
      let cursor: string | undefined;
      do {
        const page = await clients.core.listNamespacedPersistentVolumeClaim({
          namespace, limit: 200, _continue: cursor,
        });
        for (const item of page.items) {
          if (!item.metadata?.ownerReferences?.some(owner => owner.uid === uid)) continue;
          if (claimName || !item.metadata.name) throw new Error("Missing unique workspace claim");
          claimName = item.metadata.name;
        }
        cursor = page.metadata?._continue;
      } while (cursor);
      if (!claimName) throw new Error("Missing unique workspace claim");
    }
    const claim = await clients.core.readNamespacedPersistentVolumeClaim({namespace,name:claimName});
    if (!claim.metadata?.uid || claim.metadata.deletionTimestamp || claim.status?.phase !== "Bound" ||
        !claim.metadata.ownerReferences?.some(o => o.uid === uid) || (claimUid && claim.metadata.uid !== claimUid)) {
      throw new Error("Workspace claim is not bound to this sandbox");
    }
    claimUid = claim.metadata.uid;
    if (matches(sandbox)) {
      if (!stop) return undefined;
      if (pods.length === 0) return {providerLeaseId:name, state:"stopped"};
    } else if (!requested) {
      // PUT carries resourceVersion, so a competing update cannot be overwritten.
      await clients.custom.replaceNamespacedCustomObject({...target, body:{
        ...sandbox, spec:{...sandbox.spec,...desired},
      }});
      requested = true;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(input.pollMs ?? 500, remaining));
  } while (Date.now() < deadline);
  throw new Error(`Kubernetes sandbox ${action} unconfirmed`);
}
