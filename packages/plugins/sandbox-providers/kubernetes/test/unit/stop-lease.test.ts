import { describe, expect, it, vi } from "vitest";
import { changeSandboxState } from "../../src/stop-lease.js";
import type { KubeClients } from "../../src/kube-client.js";

function fixture() {
  const sandbox = {
    metadata: { name: "pc-a", uid: "sandbox-uid", resourceVersion: "1", labels: {
      "paperclip.io/company-id": "tenant", "paperclip.io/run-id": "run",
      "paperclip.io/managed-by": "paperclip-k8s-plugin",
    } },
    spec: { replicas: 1, operatingMode: "Running", volumeClaimTemplates: [{metadata:{name:"workspace"}}] },
  };
  const pvc = { metadata: { uid: "volume-uid", ownerReferences: [{uid:"sandbox-uid"}] }, status:{phase:"Bound"} };
  const pod = { metadata: {name:"pc-a",ownerReferences:[{kind:"Sandbox",name:"pc-a",uid:"sandbox-uid"}]},
    spec:{volumes:[{name:"workspace",persistentVolumeClaim:{claimName:"workspace-pc-a"}}]} };
  const get = vi.fn().mockImplementation(async () => sandbox);
  const patch = vi.fn().mockImplementation(async ({body}) => Object.assign(sandbox.spec,body.spec));
  const list = vi.fn().mockResolvedValue({items:[]});
  const read = vi.fn().mockResolvedValue(pvc);
  const clients = {custom:{getNamespacedCustomObject:get,replaceNamespacedCustomObject:patch},core:{
    listNamespacedPersistentVolumeClaim:vi.fn().mockResolvedValue({items:[{metadata:{...pvc.metadata,name:"workspace-pc-a"}}]}),listNamespacedPod:list,readNamespacedPersistentVolumeClaim:read,
    readNamespacedPod:vi.fn().mockRejectedValue(Object.assign(new Error("gone"),{code:404})),
  }} as unknown as KubeClients;
  const input = {namespace:"ns",providerLeaseId:"pc-a",companyId:"tenant",runId:"run",
    sandboxApiVersion:"agents.x-k8s.io/v1alpha1" as const, podName:"pc-a",timeoutMs:40,pollMs:1};
  return {sandbox,pvc,pod,get,patch,list,read,clients,input};
}
describe("Kubernetes workspace retention",()=>{
  it("waits for the OOM-restarted pod to disappear before confirming stop and resumes the same allocation",async()=>{
    const f=fixture();
    f.list.mockResolvedValueOnce({items:[f.pod]}).mockResolvedValueOnce({items:[f.pod]});
    await expect(changeSandboxState(f.clients,f.input,"stop")).resolves.toMatchObject({state:"stopped"});
    expect(f.sandbox.spec.replicas).toBe(0);
    await changeSandboxState(f.clients,f.input,"resume");
    expect(f.sandbox.spec.replicas).toBe(1);
  });
  it("uses operatingMode for beta",async()=>{
    const f=fixture();
    await changeSandboxState(f.clients,{...f.input,sandboxApiVersion:"agents.x-k8s.io/v1beta1"},"stop");
    expect(f.sandbox.spec.operatingMode).toBe("Suspended");
  });
  it("never confirms a running pod",async()=>{
    const f=fixture();
    f.list.mockResolvedValue({items:[f.pod]});
    await expect(changeSandboxState(f.clients,f.input,"stop")).rejects.toThrow();
  });
  it("refuses to discard an old emptyDir workspace",async()=>{
    const f=fixture();
    f.sandbox.spec.volumeClaimTemplates=[];
    await expect(changeSandboxState(f.clients,f.input,"stop")).rejects.toThrow();
    expect(f.patch).not.toHaveBeenCalled();
  });
  it("refuses to stop a different allocation",async()=>{
    const f=fixture();
    f.sandbox.metadata.labels["paperclip.io/company-id"]="other";
    await expect(changeSandboxState(f.clients,f.input,"stop")).rejects.toThrow();
    expect(f.patch).not.toHaveBeenCalled();
  });
  it("does not stop when storage is missing",async()=>{
    const f=fixture();
    f.read.mockRejectedValue(new Error("missing"));
    await expect(changeSandboxState(f.clients,f.input,"stop")).rejects.toThrow();
    expect(f.patch).not.toHaveBeenCalled();
  });
  it("only reports destroyed after checking absence",async()=>{
    const f=fixture();
    f.get.mockRejectedValue(Object.assign(new Error("gone"),{code:404}));
    await expect(changeSandboxState(f.clients,f.input,"stop")).resolves.toMatchObject({state:"destroyed"});
    expect(f.patch).not.toHaveBeenCalled();
  });
});
