import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ clients: {} as Record<string, any> }));
vi.mock("../../src/kube-client.js", () => ({
  createKubeConfig: vi.fn(() => ({})),
  makeKubeClients: vi.fn(() => h.clients),
}));
import plugin from "../../src/plugin.js";

const missing = () => Object.assign(new Error("Not found"), { code: 404 });
const params = (backend = "sandbox-cr", claim = false) => ({
  driverKey: "kubernetes", companyId: "acme", environmentId: "env",
  config: { inCluster: true, backend }, providerLeaseId: "old-sandbox",
  leaseMetadata: { namespace: "acme", backend, podName: "old-pod", secretName: "old-secret",
    ...(claim ? { sandboxClaimName: "old-claim", sandboxApiVersion: "agents.x-k8s.io/v1beta1" } : {}) },
});

beforeEach(() => {
  h.clients = {
    custom: { deleteNamespacedCustomObject: vi.fn().mockResolvedValue({}),
      getNamespacedCustomObject: vi.fn().mockRejectedValue(missing()) },
    batch: { deleteNamespacedJob: vi.fn().mockResolvedValue({}),
      readNamespacedJob: vi.fn().mockRejectedValue(missing()) },
    core: { deleteNamespacedPod: vi.fn().mockResolvedValue({}),
      deleteNamespacedSecret: vi.fn().mockResolvedValue({}),
      readNamespacedPod: vi.fn().mockRejectedValue(missing()),
      listNamespacedPod: vi.fn().mockResolvedValue({ items: [] }) },
  };
});
afterEach(() => vi.useRealTimers());

describe.each(["onEnvironmentReleaseLease", "onEnvironmentDestroyLease"] as const)("%s", method => {
  it.each([["sandbox-cr", false], ["job", false], ["sandbox-cr", true]] as const)(
    "returns a bound receipt after %s cleanup (claim=%s)", async (backend, claim) => {
      await expect(plugin.definition[method]!(params(backend, claim))).resolves.toEqual({
        providerLeaseId: "old-sandbox", state: "destroyed",
      });
    },
  );

  it("does not acknowledge a delete while the backing Pod is still running", async () => {
    vi.useFakeTimers();
    let live = true;
    h.clients.core.readNamespacedPod.mockImplementation(async () => {
      if (!live) throw missing();
      return { metadata: { name: "old-pod" }, status: { phase: "Running" } };
    });
    let settled = false;
    const result = plugin.definition[method]!(params()).then(value => { settled = true; return value; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    live = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toEqual({ providerLeaseId: "old-sandbox", state: "destroyed" });
  });

  it("propagates a read authorization failure instead of certifying termination", async () => {
    h.clients.custom.getNamespacedCustomObject.mockRejectedValue(Object.assign(new Error("Forbidden"), { code: 403 }));
    await expect(plugin.definition[method]!(params())).rejects.toThrow("Forbidden");
  });
});
