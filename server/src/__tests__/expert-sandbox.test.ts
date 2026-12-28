import { describe, expect, it } from "vitest";
import { expertSandboxErrors, setExpertImage, usesExpertSandbox, expertIsolationErrors, expertZeroTrustEnabled } from "@paperclipai/shared";
import { expertSandboxStatus } from "../services/expert-sandbox-status.js";
import { environmentNamespace, namespaceFields, newOpenCodeSandbox } from "@paperclipai/shared";

const image = "registry.example.test/runtime@sha256:" + "a".repeat(64);
const config = {
  provider: "kubernetes", backend: "sandbox-cr", runnerLifecycleMode: "per_turn",
  sandboxApiVersion: "agents.x-k8s.io/v1alpha1", reuseLease: false,
  expertZeroTrust: { enabled: true, gatewayProxyUrl: "http://proxy.test" },
};

describe("expert sandbox administration", () => {
  it.each(["a","sandbox","team-b-sandbox","x".repeat(63)])("round trips namespace %s",name=>{
    const fields=namespaceFields(name);
    expect(environmentNamespace(fields,"one")).toBe(name);
    expect(fields.namespacePrefix.length).toBeLessThanOrEqual(32);
    expect(fields.companySlug.length).toBeLessThanOrEqual(32);
  });
  it("keeps each environment independent and distinguishes direct OpenCode",()=>{
    const a=newOpenCodeSandbox({...namespaceFields("lab-one"),workspaceStorageClassName:"fast"});
    const b=newOpenCodeSandbox({...namespaceFields("lab-two"),workspaceStorageClassName:"slow"});
    expect(environmentNamespace(a,"one")).toBe("lab-one");
    expect(environmentNamespace(b,"one")).toBe("lab-two");
    expect([a.workspaceStorageClassName,b.workspaceStorageClassName]).toEqual(["fast","slow"]);
    expect(usesExpertSandbox(a)).toBe(true);
    expect(usesExpertSandbox({adapterType:"opencode_local"})).toBe(false);
  });
  it("keeps unrelated adapters, grants and egress when changing images", () => {
    const other = { adapterType: "other", runtimeImage: "custom" };
    const original = setExpertImage({ ...config, adapters: [other], imageAllowList: ["custom"], egressAllowCidrs: ["192.0.2.1/32"] }, "old");
    const changed = setExpertImage(original, image);
    expect(changed).toMatchObject({ image, imageAllowList: ["custom", image], reuseLease: false,
      adapters: [other, { adapterType: "paperclip_runner", runtimeImage: image }, { adapterType: "opencode_local", runtimeImage: image }],
      egressAllowCidrs: original.egressAllowCidrs });
    expect(expertSandboxErrors(changed)).toEqual([]);
    expect(usesExpertSandbox({adapterType:"codex_local"})).toBe(false);
  });
  it.each([undefined, true, "false", null])("rejects reuseLease %s", reuseLease => {
    expect(expertIsolationErrors({ ...config, reuseLease })).toContain("请明确关闭租约复用");
  });
  it("rejects mutable tags and missing allowlist entries", () => {
    expect(expertSandboxErrors(setExpertImage(config, "repo:latest"))).toHaveLength(2);
    expect(expertSandboxErrors({ ...setExpertImage(config, image), imageAllowList: [] })).toHaveLength(2);
  });
  it("defaults zero-trust off and needs no gateway address when disabled", () => {
    const created = setExpertImage(newOpenCodeSandbox({
      ...namespaceFields("lab-zt-off"), workspaceStorageClassName: "fast",
    }), image);
    expect(created.expertZeroTrust).toMatchObject({ enabled: false });
    expect(expertZeroTrustEnabled(created)).toBe(false);
    expect(expertSandboxErrors(created)).toEqual([]);
    expect(expertSandboxErrors({ ...created, expertZeroTrust: undefined })).toEqual([]);
    // Other isolation checks still apply when zero-trust is off.
    expect(expertIsolationErrors({ ...created, warmPool: { enabled: true } })).toContain("请关闭预热池");
    expect(expertIsolationErrors({ ...created, backend: "job" })).toContain("执行后端需选择 sandbox-cr");
    expect(expertSandboxErrors({ ...created, imageAllowList: [] })).toHaveLength(2);
  });
  it("still requires a valid gateway address when zero-trust is enabled", () => {
    const trusted = setExpertImage({
      ...config, ...namespaceFields("lab-zt"), backend: "sandbox-cr", sandboxApiVersion: "agents.x-k8s.io/v1alpha1",
    }, image);
    expect(expertZeroTrustEnabled(trusted)).toBe(true);
    expect(expertSandboxErrors({ ...trusted, expertZeroTrust: { enabled: true, gatewayProxyUrl: "" } }))
      .toContain("隔离服务地址需为有效的 HTTP 或 HTTPS URL");
    expect(expertSandboxErrors({ ...trusted, expertZeroTrust: { enabled: true, gatewayProxyUrl: "not-a-url" } }))
      .toContain("隔离服务地址需为有效的 HTTP 或 HTTPS URL");
    expect(expertSandboxErrors({ ...trusted, expertZeroTrust: { enabled: false, gatewayProxyUrl: "" } })).toEqual([]);
    expect(expertSandboxErrors({ ...trusted, expertZeroTrust: { enabled: true, gatewayProxyUrl: "  http://proxy.test  " } })).toEqual([]);
    expect(expertSandboxErrors(trusted)).toEqual([]);
  });
  it("reports unknown on RBAC denial", async () => {
    const status = await expertSandboxStatus("sandbox", async () => { throw Error("denied"); });
    expect(status).toMatchObject({ namespaceReadable: false, classes: null });
  });
  it("only returns relevant storage and namespace data", async () => {
    const status = await expertSandboxStatus("sandbox", async path => path.includes("namespaces")
      ? { metadata: {labels: {"paperclip.io/company-id": "one","paperclip.io/managed-by":"paperclip-k8s-plugin"}} }
      : { items: [{ metadata: { name: "dynamic" }, reclaimPolicy: "Delete", parameters: { private: true } }] });
    expect(status).toMatchObject({ owner: "one", managed: true });
    expect(status.classes).toEqual([{name: "dynamic", policy: "Delete", isDefault:false}]);
  });
});
