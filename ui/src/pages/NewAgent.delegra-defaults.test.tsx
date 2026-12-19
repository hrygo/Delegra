// @vitest-environment jsdom
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  api, envApi, settings, secrets, state, managedApi, adapterApi,
  root, container, cache, settle, click, fill, render, connect, pass,
  renderCurrentParams,
} from "./NewAgent.test-support";

describe("New agent setup (Delegra defaults)", () => {
  it("starts a new Codex agent with a custom Responses gateway and saves only its connection binding", async () => {
    await render("codex_local");
    expect(container.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe("AdvancedCustom Gateway");
    await vi.waitFor(() => expect(container.querySelector('[aria-label="Provider URL"]')).toBeTruthy());
    expect(container.textContent).toContain("OpenAI Responses · Codex");
    expect(managedApi.create).not.toHaveBeenCalled();
    expect(api.testEnvironment).not.toHaveBeenCalled();
    await fill("Provider URL", "https://gateway.example.test/v1");
    await fill("API key", "fixture-gateway-key");
    await click("Save connection");
    await vi.waitFor(() => expect(managedApi.create).toHaveBeenCalledExactlyOnceWith("company-1", expect.objectContaining({
      provider: "openai", method: "api_key", apiKey: "fixture-gateway-key",
      routing: expect.objectContaining({ kind: "gateway", protocol: "responses", auth: "bearer", baseUrl: "https://gateway.example.test/v1" }),
    })));
    await click("Use connection");
    expect(container.textContent).toContain("Configure your agent");
    expect(api.update).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      runtimeConfig: expect.objectContaining({ aiConnection: expect.objectContaining({
        provider: "openai", method: "api_key", connectionId: "managed-connection", grantId: "managed-grant",
      }) }),
    }), "company-1");
    expect(JSON.stringify(api.update.mock.calls)).not.toContain("fixture-gateway-key");
    expect(JSON.stringify(window.localStorage)).not.toContain("fixture-gateway-key");
    await click("1Connect");
    expect(container.querySelector('[aria-label="Provider URL"]')).toBeNull();
    const useConnection = [...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "Use connection");
    expect(useConnection?.disabled).toBe(false);
  });

  it("retains an explicitly chosen Codex sign-in method when returning to Connect", async () => {
    await render("codex_local");
    await click("OpenAIAPI key");
    await click("2Configure");
    await click("Connect model");
    expect(container.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe("OpenAIAPI key");
    expect(container.querySelector('[aria-label="API key"]')).toBeTruthy();
  });

  it("restores an existing Codex subscription rather than replacing it with the new default", async () => {
    const id = "00000000-0000-4000-8000-000000000093";
    const binding = { provider: "openai", method: "subscription", mode: "responsible_user" };
    state.params = new URLSearchParams({ name: "Atlas", adapterType: "codex_local", runner: "auto", setupAgentId: id });
    api.get.mockResolvedValue({ id, companyId: "company-1", name: "Atlas", role: "general", adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex" }, runtimeConfig: { aiConnection: binding }, lifecycleState: "paused",
      pauseReason: "setup", defaultEnvironmentId: null, status: "paused" });
    await renderCurrentParams();
    expect(container.textContent).toContain("Configure your agent");
    expect(api.update).not.toHaveBeenCalled();
    await click("1Connect");
    expect(container.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe("OpenAISubscription");
    expect(managedApi.create).not.toHaveBeenCalled();
  });

  it.each([
    ["CODEX_HOME", "OpenAISubscription"],
    ["OPENAI_API_KEY", "OpenAIAPI key"],
  ])("retains a legacy Codex draft's %s credential method", async (key, expectedMode) => {
    const id = "00000000-0000-4000-8000-000000000093";
    state.params = new URLSearchParams({ name: "Atlas", adapterType: "codex_local", runner: "auto", setupAgentId: id });
    api.get.mockResolvedValue({ id, companyId: "company-1", name: "Atlas", role: "general", adapterType: "codex_local",
      adapterConfig: { env: { [key]: { type: "secret_ref", secretId: "saved-secret", version: "latest" } } },
      runtimeConfig: {}, lifecycleState: "paused", pauseReason: "setup", defaultEnvironmentId: null, status: "paused" });
    await renderCurrentParams();
    expect(container.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe(expectedMode);
    expect(api.update).not.toHaveBeenCalled();
    expect(managedApi.create).not.toHaveBeenCalled();
  });

  it("preserves a legacy Codex subscription binding when saving its restored draft", async () => {
    const id = "00000000-0000-4000-8000-000000000093";
    const codexHome = { type: "secret_ref", secretId: "saved-secret", version: "latest" };
    state.params = new URLSearchParams({ name: "Atlas", adapterType: "codex_local", runner: "auto", setupAgentId: id });
    api.get.mockResolvedValue({ id, companyId: "company-1", name: "Atlas", role: "general", adapterType: "codex_local",
      adapterConfig: { env: { CODEX_HOME: codexHome } }, runtimeConfig: {}, lifecycleState: "paused",
      pauseReason: "setup", defaultEnvironmentId: null, status: "paused" });
    await renderCurrentParams();
    await click("Back");
    expect(api.update.mock.calls.at(-1)![1].adapterConfig.env.CODEX_HOME).toEqual(codexHome);
  });
});
