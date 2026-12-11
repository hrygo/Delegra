import { describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { KubeConfig, CustomObjectsApi, CoreV1Api, BatchV1Api } from "@kubernetes/client-node";
import { confirmLeaseTermination, type LeaseTerminationInput } from "../../src/lease-termination.js";
import type { KubeClients } from "../../src/kube-client.js";

const missing = () => Object.assign(new Error("Not found"), { code: 404 });
const input: LeaseTerminationInput = {
  namespace: "acme", providerLeaseId: "old", backend: "sandbox-cr",
  podName: "old-pod", sandboxClaimName: null, timeoutMs: 50, pollMs: 5,
};
function clients() {
  return {
    core: { listNamespacedPod: vi.fn().mockResolvedValue({ items: [] }),
      readNamespacedPod: vi.fn().mockRejectedValue(missing()) },
    batch: { readNamespacedJob: vi.fn().mockRejectedValue(missing()) },
    custom: { getNamespacedCustomObject: vi.fn().mockRejectedValue(missing()) },
  };
}
const confirm = (c: ReturnType<typeof clients>, overrides: Partial<LeaseTerminationInput> = {}) =>
  confirmLeaseTermination(c as unknown as KubeClients, { ...input, ...overrides });

describe("lease termination observation", () => {
  it("certifies repeated cleanup of an already absent allocation", async () => {
    const c = clients();
    for (let n = 0; n < 2; n++) await expect(confirm(c)).resolves.toEqual({ providerLeaseId: "old", state: "destroyed" });
  });

  it.each(["Sandbox", "Job"])("finds an orphan %s Pod with no remembered name or labels", async kind => {
    const c = clients();
    c.core.listNamespacedPod.mockResolvedValue({ items: [{ metadata: { name: "another-pod",
      ownerReferences: [{ kind, name: "old" }] }, status: { phase: "Running" } }] });
    await expect(confirm(c, { backend: kind === "Job" ? "job" : "sandbox-cr", podName: null }))
      .rejects.toThrow("kubernetes_termination_unconfirmed");
  });

  it("does not certify a terminal Pod until deletion finishes", async () => {
    const c = clients();
    c.core.readNamespacedPod.mockResolvedValue({ status: { phase: "Failed" } });
    await expect(confirm(c)).rejects.toThrow("kubernetes_termination_unconfirmed");
  });

  it("waits for the Claim producer even when the old Sandbox and Pod are absent", async () => {
    const c = clients();
    c.custom.getNamespacedCustomObject.mockImplementation(async ({ plural }) => {
      if (plural === "sandboxclaims") return { metadata: { deletionTimestamp: new Date() } };
      throw missing();
    });
    await expect(confirm(c, { sandboxClaimName: "claim" })).rejects.toThrow("kubernetes_termination_unconfirmed");
  });

  it("skips the Pod list while a producer or remembered Pod still exists", async () => {
    const c = clients();
    c.custom.getNamespacedCustomObject.mockImplementation(async ({ plural }) => {
      if (plural === "sandboxclaims") return { metadata: { deletionTimestamp: new Date() } };
      throw missing();
    });
    await expect(confirm(c, { sandboxClaimName: "claim" })).rejects.toThrow("kubernetes_termination_unconfirmed");
    expect(c.core.listNamespacedPod).not.toHaveBeenCalled();
  });

  it("reads every Pod-list page and ignores unrelated spare Pods", async () => {
    const c = clients();
    c.core.listNamespacedPod.mockImplementation(async ({ _continue }) => _continue
      ? { items: [{ metadata: { name: "spare", ownerReferences: [{ kind: "Sandbox", name: "other" }] } }] }
      : { items: [], metadata: { continue: "second-page", _continue: "second-page" } });
    await expect(confirm(c)).resolves.toMatchObject({ state: "destroyed" });
    expect(c.core.listNamespacedPod).toHaveBeenCalledTimes(2);
  });

  it("does not mistake a live Pod on a later list page for an empty result", async () => {
    const c = clients();
    c.core.listNamespacedPod.mockImplementation(async ({ _continue }) => _continue
      ? { items: [{ metadata: { labels: { "agents.x-k8s.io/sandbox-name": "old" } } }] }
      : { items: [], metadata: { _continue: "second-page" } });
    await expect(confirm(c)).rejects.toThrow("kubernetes_termination_unconfirmed");
  });

  it("stops Pod pagination as soon as an associated Pod is found", async () => {
    const c = clients();
    c.core.listNamespacedPod.mockImplementation(async ({ _continue }) => _continue
      ? { items: [{ metadata: { name: "unexpected-page" } }] }
      : { items: [{ metadata: { labels: { "agents.x-k8s.io/sandbox-name": "old" } } }], metadata: { _continue: "second-page" } });
    await expect(confirm(c)).rejects.toThrow("kubernetes_termination_unconfirmed");
    expect(c.core.listNamespacedPod).toHaveBeenCalled();
    expect(c.core.listNamespacedPod).not.toHaveBeenCalledWith(
      expect.objectContaining({ _continue: "second-page" }), expect.anything(),
    );
  });

  it.each([403, 500])("keeps API failure %s as failure", async code => {
    const c = clients();
    c.core.listNamespacedPod.mockRejectedValue(Object.assign(new Error(`HTTP ${code}`), { code }));
    await expect(confirm(c)).rejects.toThrow(`HTTP ${code}`);
  });

  it("rejects an invalid observation instead of treating it as an empty list", async () => {
    const c = clients();
    c.core.listNamespacedPod.mockResolvedValue({});
    await expect(confirm(c)).rejects.toThrow("kubernetes_termination_observation_invalid");
  });

  it("aborts actual stalled client HTTP I/O at the confirmation deadline", async () => {
    let aborted = false;
    const server = createServer((_req, response) => { response.on("close", () => { aborted = true; }); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    const kc = new KubeConfig();
    kc.loadFromOptions({ clusters: [{ name: "test", skipTLSVerify: true, server: `http://127.0.0.1:${address.port}` }],
      users: [{ name: "test" }], contexts: [{ name: "test", cluster: "test", user: "test" }], currentContext: "test" });
    const real = { core: kc.makeApiClient(CoreV1Api), batch: kc.makeApiClient(BatchV1Api),
      custom: kc.makeApiClient(CustomObjectsApi) } as KubeClients;
    try {
      await expect(confirmLeaseTermination(real, { ...input, timeoutMs: 100 }))
        .rejects.toThrow("kubernetes_termination_unconfirmed");
      await vi.waitFor(() => expect(aborted).toBe(true));
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  });
});
