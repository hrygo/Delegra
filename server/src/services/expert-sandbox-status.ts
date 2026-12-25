import { readFile } from "node:fs/promises";
import { get } from "node:https";
import { sandboxRecord } from "@paperclipai/shared";

const account = "/var/run/secrets/kubernetes.io/serviceaccount";

async function readCluster(path: string) {
  if (!process.env.KUBERNETES_SERVICE_HOST) return null;
  const [ca, token] = await Promise.all([readFile(account + "/ca.crt"), readFile(account + "/token", "utf8")]);
  return new Promise<Record<string, unknown> | null>((resolve, reject) => {
    get({
      hostname: "kubernetes.default.svc", path, ca, signal: AbortSignal.timeout(4000),
      headers: { authorization: "Bearer " + token.trim() },
    }, res => {
      if (res.statusCode !== 200) { res.resume(); resolve(null); return; }
      let data = "";
      res.setEncoding("utf8");
      res.on("error", reject);
      res.on("data", chunk => {
        data += chunk;
        if (data.length > 4_000_000) res.destroy(new Error("Cluster response too large"));
      });
      res.on("end", () => {
        try { resolve(sandboxRecord(JSON.parse(data))); } catch { resolve(null); }
      });
    }).on("error", reject);
  });
}

export async function expertSandboxStatus(namespace: string, query = readCluster) {
  const company = process.env.DELEGRA_COMPANY_ID?.trim() || null;
  const valid = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(namespace);
  const [ns, storage, defaults] = await Promise.all([
    valid ? query("/api/v1/namespaces/" + namespace).catch(() => null) : null,
    query("/apis/storage.k8s.io/v1/storageclasses").catch(() => null),
    readFile("/etc/delegra/kubernetes-workspace-classes.json", "utf8")
      .then(text => sandboxRecord(JSON.parse(text))[namespace]).catch(() => null),
  ]);
  const labels = sandboxRecord(sandboxRecord(ns?.metadata).labels);
  const owner = labels["paperclip.io/company-id"];
  return {
    defaults: {
      namespacePrefix: process.env.DELEGRA_SANDBOX_PREFIX,
      companySlug: process.env.DELEGRA_SANDBOX_SLUG,
      nodeArch: process.arch === "arm64" ? "arm64" : "amd64",
      workspaceStorageClassName: process.env.DELEGRA_SANDBOX_STORAGE_CLASS,
      gatewayProxyNamespace: process.env.DELEGRA_SANDBOX_PROXY_NAMESPACE,
      gatewayProxyUrl: process.env.DELEGRA_SANDBOX_PROXY_URL,
    },
    company, namespace,
    namespaceReadable: !!ns, owner: typeof owner === "string" ? owner : null,
    managed: labels["paperclip.io/managed-by"] === "paperclip-k8s-plugin",
    mappedClass: typeof defaults === "string" ? defaults : null,
    classes: Array.isArray(storage?.items) ? storage.items.map(item => ({
      name: String(item.metadata.name), policy: String(item.reclaimPolicy ?? "Delete"),
      isDefault: item.metadata.annotations?.["storageclass.kubernetes.io/is-default-class"] === "true",
    })) : null,
  };
}
