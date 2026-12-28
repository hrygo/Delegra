import { describe, it, expect } from "vitest";
import { parseKubernetesProviderConfig } from "../../src/types.js";
import { workspaceClass } from "../../src/workspace-storage.js";
import { newOpenCodeSandbox, setExpertImage, expertSandboxErrors } from "../../../../../shared/src/expert-sandbox.js";

describe("kubernetesProviderConfigSchema", () => {
  it("parses the initial ARM64 settings after a form JSON round trip", () => {
    const image = "registry.test/runtime@sha256:" + "a".repeat(64);
    const config = JSON.parse(JSON.stringify(setExpertImage(newOpenCodeSandbox({
      namespacePrefix:"team-test-", companySlug:"sandbox", nodeArch:"arm64",
      workspaceStorageClassName:"test-workspace", gatewayProxyUrl:"http://proxy.test",
    }), image)));
    expect(expertSandboxErrors(config)).toEqual([]);
    expect(config.reuseLease).toBe(false);
    const parsed = parseKubernetesProviderConfig(config);
    expect(parsed).toMatchObject({reuseLease:false, image});
    expect(parsed.namespacePrefix + parsed.companySlug).toBe("team-test-sandbox");
    expect(parsed.workspaceSizeLimit).toBe("8Gi");
    expect(parsed.adapters?.map(a => a.runtimeImage)).toEqual([image, image]);
    expect(() => parseKubernetesProviderConfig({...config, workspaceSizeLimit:"0Gi"})).toThrow();
  });
  it("prefers explicit workspace storage over namespace defaults and rejects invalid names", () => {
    const classes = { sandbox: "msp-sc-test" };
    const cfg = parseKubernetesProviderConfig({ inCluster: true, workspaceStorageClassName: "fast.ssd" });
    expect(workspaceClass("sandbox", cfg.workspaceStorageClassName, classes)).toBe("fast.ssd");
    expect(workspaceClass("sandbox", undefined, classes)).toBe("msp-sc-test");
    expect(workspaceClass("other", undefined, classes)).toBeUndefined();
    expect(() => parseKubernetesProviderConfig({ inCluster: true, workspaceStorageClassName: "bad/path" })).toThrow();
  });
  it("accepts inCluster=true with no kubeconfig and sets safe defaults", () => {
    const parsed = parseKubernetesProviderConfig({ inCluster: true });
    expect(parsed.inCluster).toBe(true);
    expect(parsed.namespacePrefix).toBe("paperclip-");
    expect(parsed.imageAllowList).toEqual([]);
    expect(parsed.egressMode).toBe("standard");
    expect(parsed.jobTtlSecondsAfterFinished).toBe(900);
    expect(parsed.requireImmutableDigest).toBe(false);
    expect(parsed.nodeArch).toBe("any");
    expect(parsed.priorityClassName).toBeUndefined();
    expect(parsed.sandboxApiVersion).toBe("agents.x-k8s.io/v1alpha1");
    expect(parsed.expertZeroTrust).toBeUndefined();
  });

  it("treats zero-trust as opt-in and only validates gatewayProxyUrl when enabled", () => {
    const off = parseKubernetesProviderConfig({
      inCluster: true,
      expertZeroTrust: { enabled: false, gatewayProxyUrl: "" },
    });
    expect(off.expertZeroTrust?.enabled).toBe(false);
    expect(off.expertZeroTrust?.gatewayProxyPort).toBe(8443);
    expect(() =>
      parseKubernetesProviderConfig({ inCluster: true, expertZeroTrust: { enabled: true } }),
    ).toThrow(/gatewayProxyUrl/);
    expect(() =>
      parseKubernetesProviderConfig({
        inCluster: true,
        expertZeroTrust: { enabled: true, gatewayProxyUrl: "not-a-url" },
      }),
    ).toThrow(/gatewayProxyUrl/);
    const on = parseKubernetesProviderConfig({
      inCluster: true,
      expertZeroTrust: { enabled: true, gatewayProxyUrl: "http://proxy.test" },
    });
    expect(on.expertZeroTrust).toMatchObject({ enabled: true, gatewayProxyUrl: "http://proxy.test" });
    const padded = parseKubernetesProviderConfig({
      inCluster: true,
      expertZeroTrust: { enabled: true, gatewayProxyUrl: "  http://proxy.test  " },
    });
    expect(padded.expertZeroTrust?.gatewayProxyUrl).toBe("http://proxy.test");
  });

  it("accepts expert scheduling options", () => {
    const parsed = parseKubernetesProviderConfig({
      inCluster: true,
      requireImmutableDigest: true,
      nodeArch: "arm64",
      priorityClassName: "paperclip-expert-interactive",
      sandboxApiVersion: "agents.x-k8s.io/v1beta1",
    });
    expect(parsed.requireImmutableDigest).toBe(true);
    expect(parsed.nodeArch).toBe("arm64");
    expect(parsed.priorityClassName).toBe("paperclip-expert-interactive");
    expect(parsed.sandboxApiVersion).toBe("agents.x-k8s.io/v1beta1");
  });

  it("accepts inline kubeconfig", () => {
    const parsed = parseKubernetesProviderConfig({
      inCluster: false,
      kubeconfig: "apiVersion: v1\nkind: Config\n",
    });
    expect(parsed.kubeconfig).toContain("apiVersion");
  });

  it("rejects when neither inCluster nor any kubeconfig source is set", () => {
    expect(() => parseKubernetesProviderConfig({ inCluster: false })).toThrow(
      /requires one of `inCluster` or `kubeconfig`/,
    );
  });

  it("rejects invalid companySlug", () => {
    expect(() =>
      parseKubernetesProviderConfig({ inCluster: true, companySlug: "INVALID UPPER" }),
    ).toThrow();
  });

  it("rejects egressAllowCidrs entries that are not valid CIDR", () => {
    expect(() =>
      parseKubernetesProviderConfig({ inCluster: true, egressAllowCidrs: ["not-a-cidr"] }),
    ).toThrow(/CIDR/i);
  });
});
