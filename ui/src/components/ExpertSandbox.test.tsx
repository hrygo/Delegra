// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { ExpertSandboxFields, ExpertReadiness } from "./ExpertSandbox";

vi.mock("@/api/client", () => ({ api: { get: vi.fn() } }));

it("distinguishes missing from disabled, edits both runtime images and reports stale tests", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = new QueryClient();
  client.setQueryData(["expert-cluster", "one", "paperclip-one", undefined, true, undefined], {
    company: "one", namespaceReadable: true, owner: "one", managed: true,
    classes: [{ name: "fast", policy: "Delete", isDefault: true }],
  });
  const save = vi.fn();
  try {
    await act(async () => root.render(<QueryClientProvider client={client}>
      <ExpertSandboxFields config={{inCluster:true,adapterType:"opencode_local",adapters:[{adapterType:"paperclip_runner"}]}} company="one" onChange={save} />
    </QueryClientProvider>));
    expect(container.textContent).toContain("Delete");
    const reuse = Array.from(container.querySelectorAll("select")).find(e => e.parentElement?.textContent?.includes("租约复用"))!;
    expect(reuse.value).toBe("");
    reuse.value = "false";
    await act(async () => { reuse.dispatchEvent(new Event("change", {bubbles:true})); });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({reuseLease:false}));
    const image = container.querySelector('input[aria-label="沙箱运行镜像"]')!;
    const value = "registry.test/expert@sha256:" + "a".repeat(64);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(image,value);
    await act(async () => { image.dispatchEvent(new Event("input", {bubbles:true})); });
    expect(save.mock.lastCall?.[0].adapters.map((a:{runtimeImage:string}) => a.runtimeImage)).toEqual([value,value]);
    await act(async () => root.render(<QueryClientProvider client={client}>
      <ExpertReadiness config={{}} company="one" connected pending={false} failed={false} stale pluginReady />
    </QueryClientProvider>));
    expect(container.textContent).toContain("需重测");
  } finally {
    await act(async () => root.unmount());
    client.clear();
  }
});

it("keeps zero-trust collapsed and off by default, showing proxy fields only when enabled", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = new QueryClient();
  client.setQueryData(["expert-cluster", "one", "paperclip-one", undefined, true, undefined], {
    company: "one", namespaceReadable: true, owner: "one", managed: true,
    classes: [{ name: "fast", policy: "Delete", isDefault: true }],
  });
  const save = vi.fn();
  const baseConfig = {
    inCluster: true, adapterType: "opencode_local", adapters: [{ adapterType: "paperclip_runner" }],
  };
  try {
    await act(async () => root.render(<QueryClientProvider client={client}>
      <ExpertSandboxFields config={{ ...baseConfig, expertZeroTrust: { enabled: false } }} company="one" onChange={save} />
    </QueryClientProvider>));
    const details = container.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(container.textContent).toContain("零信任代理（可选）");
    expect(container.textContent).not.toContain("隔离代理地址");
    const checkbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    await act(async () => {
      checkbox.click();
    });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      expertZeroTrust: expect.objectContaining({ enabled: true }),
    }));

    await act(async () => root.render(<QueryClientProvider client={client}>
      <ExpertSandboxFields config={{ ...baseConfig, expertZeroTrust: { enabled: true, gatewayProxyUrl: "http://proxy.test" } }}
        company="one" onChange={save} />
    </QueryClientProvider>));
    expect(container.textContent).toContain("隔离代理地址");
    expect(container.querySelector("details")!.open).toBe(true);
  } finally {
    await act(async () => root.unmount());
    client.clear();
  }
});
