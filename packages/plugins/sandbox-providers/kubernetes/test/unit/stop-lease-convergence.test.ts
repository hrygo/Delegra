import { expect, it, vi } from "vitest";
import { changeSandboxState } from "../../src/stop-lease.js";
import type { KubeClients } from "../../src/kube-client.js";

const input = {
  namespace: "test", providerLeaseId: "box", companyId: "company", runId: "run", podName: null,
  sandboxApiVersion: "agents.x-k8s.io/v1alpha1" as const, pollMs: 1, timeoutMs: 1000,
};

function setup(states: number[]) {
  const claim = { metadata: { name: "work", uid: "work-id", ownerReferences: [{ uid: "box-id" }] },
    status: { phase: "Bound" } };
  const list = vi.fn(async (_query: { _continue?: string }) => ({
    items: [claim], metadata: {} as { _continue?: string },
  }));
  const replace = vi.fn();
  let index = 0;
  const clients = {
    custom: {
      getNamespacedCustomObject: async () => ({
        metadata: { name: "box", uid: "box-id", resourceVersion: "1", labels: {
          "paperclip.io/managed-by": "paperclip-k8s-plugin",
          "paperclip.io/company-id": "company", "paperclip.io/run-id": "run",
        } },
        spec: { replicas: states[Math.min(index++, states.length - 1)],
          volumeClaimTemplates: [{ metadata: { name: "workspace" } }] },
      }),
      replaceNamespacedCustomObject: replace,
    },
    core: {
      listNamespacedPod: async () => ({ items: [] }),
      listNamespacedPersistentVolumeClaim: list,
      readNamespacedPersistentVolumeClaim: async () => claim,
    },
  } as unknown as KubeClients;
  return { clients, replace, list, claim };
}

it("finds the workspace on a later page after pod removal", async () => {
  const { clients, list } = setup([0]);
  list.mockResolvedValueOnce({ items: [], metadata: { _continue: "next" } });
  await expect(changeSandboxState(clients, input, "stop")).resolves.toMatchObject({ state: "stopped" });
  expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ _continue: "next", limit: 200 }));
});

it("rejects a second owned workspace across pages before writing", async () => {
  const { clients, list, replace, claim } = setup([1]);
  list.mockResolvedValueOnce({ items: [{ ...claim, metadata: { ...claim.metadata, name: "extra", uid: "extra" } }],
    metadata: { _continue: "next" } });
  await expect(changeSandboxState(clients, input, "stop")).rejects.toThrow("Missing unique workspace claim");
  expect(replace).not.toHaveBeenCalled();
});

for (const action of ["stop", "resume"] as const) {
  it("waits for delayed " + action + " without a second write", async () => {
    const { clients, replace } = setup(action === "stop" ? [1, 1, 0] : [0, 0, 1]);
    const result = await changeSandboxState(clients, input, action);
    expect(result).toEqual(action === "stop" ? { state: "stopped", providerLeaseId: "box" } : undefined);
    expect(replace).toHaveBeenCalledTimes(1);
  });
}

it("does not confirm a stop when the state never changes", async () => {
  const { clients, replace } = setup([1]);
  await expect(changeSandboxState(clients, { ...input, timeoutMs: 30 }, "stop")).rejects.toThrow("stop unconfirmed");
  expect(replace).toHaveBeenCalledTimes(1);
});
