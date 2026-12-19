// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentProviderConnection } from "./AgentProviderConnection";

const mocks = vi.hoisted(() => ({
  healthGet: vi.fn(),
  startLocalLogin: vi.fn(),
  checkLocalLogin: vi.fn(),
  submitLocalLoginCode: vi.fn(),
  cancelLocalLogin: vi.fn(),
  connectLocal: vi.fn(),
  listConnections: vi.fn(),
}));

vi.mock("@/api/health", () => ({ healthApi: { get: mocks.healthGet } }));
vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    startLocalLogin: mocks.startLocalLogin,
    checkLocalLogin: mocks.checkLocalLogin,
    submitLocalLoginCode: mocks.submitLocalLoginCode,
    cancelLocalLogin: mocks.cancelLocalLogin,
    connectLocal: mocks.connectLocal,
    list: mocks.listConnections,
    create: vi.fn(),
    loginResult: vi.fn(),
  },
}));
vi.mock("@/api/agents", () => ({
  agentsApi: { getAdapterAuthSignal: vi.fn().mockResolvedValue({ status: "absent" }) },
}));
vi.mock("../onboarding/SavedProviderKeySelect", () => ({
  SavedProviderKeySelect: () => null,
  useSavedProviderKeys: () => ({
    options: [],
    subscriptions: [],
    loading: false,
    error: false,
    storedLogin: { data: undefined, isPending: false, isError: false, isFetching: false },
  }),
}));

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.startLocalLogin.mockResolvedValue({ sessionId: "hosted-session-1", expiresAt: "2099-01-01T00:00:00Z" });
  mocks.checkLocalLogin.mockResolvedValue({
    status: "sign_in_required",
    authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=hosted-ui-state",
  });
  mocks.submitLocalLoginCode.mockResolvedValue({ ok: true });
  mocks.cancelLocalLogin.mockResolvedValue({});
  mocks.connectLocal.mockResolvedValue({ connectionId: "conn-1", grantId: "grant-1" });
  mocks.listConnections.mockResolvedValue({ currentUserId: "u1", canManageConnections: true, connections: [] });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

function renderConnection(adapterType: "antigravity_runtime" | "claude_local" | "codex_local", localEnvironment: boolean, presentation: boolean | "other-models" | "connect-page" = false, onComplete = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const provider = adapterType === "antigravity_runtime" ? "google" : adapterType === "claude_local" ? "anthropic" : "openai";
  flushSync(() => {
    root.render(
      <QueryClientProvider client={client}>
        <AgentProviderConnection
          companyId="company-1"
          adapterType={adapterType}
          environmentId="sandbox-env-1"
          canLogin={false}
          localEnvironment={localEnvironment}
          onBack={() => {}}
          onConnected={() => {}}
          testConnection={async () => true}
          managedAccount={{
            defaultAccountDialog: presentation === true,
            providerDialog: presentation === "other-models",
            connectPage: presentation === "connect-page",
            intent: {
              provider,
              method: "subscription",
              name: "Test Account",
              ownership: "personal",
              agentIds: [],
              allAgents: true,
            },
            onComplete,
          }}
        />
      </QueryClientProvider>,
    );
  });
}

describe("Connect account dialog", () => {
  it.each([
    ["claude_local", "Waiting for code…", true],
    ["codex_local", "Waiting…", true],
    ["codex_local", "Waiting…", "other-models"],
    ["claude_local", "Waiting for code…", "connect-page"],
  ] as const)("keeps %s sign-in in the panel", async (adapter, waiting, presentation) => {
    mocks.healthGet.mockResolvedValue({ localAiLoginSupported: true });
    mocks.checkLocalLogin.mockResolvedValue({
      status: "sign_in_required", authorizationUrl: "https://example.test/login", code: "TEST-CODE",
    });
    renderConnection(adapter, true, presentation);
    const button = (label: string) => Array.from(host.querySelectorAll("button")).find(b => b.textContent === label);
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    try {
      await vi.waitFor(() => expect(button("Sign in")?.disabled).toBe(false));
      flushSync(() => button("Sign in")!.click());
      expect(open).toHaveBeenCalledOnce();
      expect(button(waiting)?.disabled).toBe(true);
      expect(button("Next")).toBeUndefined();
      expect(button("Back")).toBeUndefined();
      expect(host.querySelector("a")).toBeNull();
    } finally {
      open.mockRestore();
    }
  });

  it("saves a ready account and completes once", async () => {
    mocks.healthGet.mockResolvedValue({ localAiLoginSupported: true });
    mocks.checkLocalLogin.mockResolvedValue({ status: "ready" });
    const complete = vi.fn();
    renderConnection("codex_local", true, true, complete);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(mocks.connectLocal).toHaveBeenCalledOnce();
  });
});

describe("AgentProviderConnection hosted Google sign-in gating", () => {
  it("enables hosted Google redirect sign-in for antigravity_runtime on non-local environments", async () => {
    mocks.healthGet.mockResolvedValue({
      status: "ok",
      deploymentMode: "authenticated",
      deploymentExposure: "public",
      localAiLoginSupported: false,
      hostedGoogleAiLoginSupported: true,
    });
    renderConnection("antigravity_runtime", false);

    await vi.waitFor(() => expect(mocks.startLocalLogin).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(host.querySelector('input[aria-label="Antigravity authorization code or callback URL"]')).not.toBeNull());
    expect(host.querySelector('a[href="https://accounts.google.com/o/oauth2/v2/auth?state=hosted-ui-state"]')).not.toBeNull();
    expect(host.querySelector('img[src="/brands/apps/antigravity.svg"]')).not.toBeNull();
    expect(host.textContent).toContain("Antigravity");
    expect(host.textContent).toContain("Sign in to Antigravity");
    expect(host.textContent).toContain("authorization code or full callback URL");

    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    try {
      const signInCta = Array.from(host.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Sign in to Antigravity",
      ) as HTMLButtonElement | undefined;
      expect(signInCta).toBeDefined();
      expect(signInCta!.disabled).toBe(false);
      flushSync(() => signInCta!.click());
      expect(openSpy).toHaveBeenCalledWith(
        "https://accounts.google.com/o/oauth2/v2/auth?state=hosted-ui-state",
        "_blank",
        "noreferrer,noopener",
      );
    } finally {
      openSpy.mockRestore();
    }
  });

  it("turns the primary footer button into Start sign in when Google sign-in fails or expires and retries on click", async () => {
    mocks.healthGet.mockResolvedValue({
      status: "ok",
      deploymentMode: "authenticated",
      deploymentExposure: "public",
      localAiLoginSupported: false,
      hostedGoogleAiLoginSupported: true,
    });
    mocks.checkLocalLogin
      .mockResolvedValueOnce({
        status: "expired",
        error: "Google sign-in did not complete. Start sign-in again.",
      })
      .mockResolvedValueOnce({
        status: "sign_in_required",
        authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=retried-state",
      });
    renderConnection("antigravity_runtime", false);

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Google sign-in did not complete. Start sign-in again.");
    });
    const startSignInCta = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Start sign in",
    ) as HTMLButtonElement | undefined;
    expect(startSignInCta).toBeDefined();
    expect(startSignInCta!.disabled).toBe(false);
    // Redundant inline retry link is hidden when the footer owns Start sign in.
    expect(Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Restart sign-in",
    )).toBeUndefined();

    flushSync(() => startSignInCta!.click());
    await vi.waitFor(() => expect(mocks.startLocalLogin).toHaveBeenCalledTimes(2));
    expect(mocks.startLocalLogin).toHaveBeenLastCalledWith(
      "company-1",
      expect.objectContaining({ provider: "google", method: "subscription", restart: true }),
    );
    await vi.waitFor(() => {
      const signInCta = Array.from(host.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Sign in to Antigravity",
      ) as HTMLButtonElement | undefined;
      expect(signInCta).toBeDefined();
      expect(signInCta!.disabled).toBe(false);
    });
  });

  it("switches the primary footer button back to Connect once Antigravity sign-in is ready", async () => {
    mocks.healthGet.mockResolvedValue({
      status: "ok",
      deploymentMode: "authenticated",
      deploymentExposure: "public",
      localAiLoginSupported: false,
      hostedGoogleAiLoginSupported: true,
    });
    mocks.checkLocalLogin.mockResolvedValue({
      status: "ready",
      accountLabel: "dotta@paperclip.ing",
    });
    renderConnection("antigravity_runtime", false);

    await vi.waitFor(() => {
      const connectCta = Array.from(host.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Connect",
      ) as HTMLButtonElement | undefined;
      expect(connectCta).toBeDefined();
      expect(connectCta!.disabled).toBe(false);
    });
  });

  it("still exposes the Antigravity redirect paste field when local login is also supported (remote private/trusted host)", async () => {
    mocks.healthGet.mockResolvedValue({
      status: "ok",
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      localAiLoginSupported: true,
      hostedGoogleAiLoginSupported: true,
    });
    renderConnection("antigravity_runtime", true);

    await vi.waitFor(() => expect(mocks.startLocalLogin).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(host.querySelector('input[aria-label="Antigravity authorization code or callback URL"]')).not.toBeNull());
    expect(host.textContent).toContain("another machine");
    expect(host.textContent).toContain("127.0.0.1");
  });

  it.each(["claude_local", "codex_local"] as const)("keeps local login disabled for %s on hosted instances", async (adapterType) => {
    mocks.healthGet.mockResolvedValue({
      status: "ok",
      deploymentMode: "authenticated",
      deploymentExposure: "public",
      localAiLoginSupported: false,
      hostedGoogleAiLoginSupported: true,
    });
    renderConnection(adapterType, false);

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(mocks.startLocalLogin).not.toHaveBeenCalled();
    expect(host.textContent).toContain("does not support browser sign-in");
  });
});


describe("Delegra new-agent connection defaults", () => {
  function renderWithoutManagedAccount(
    adapterType: "codex_local" | "claude_local",
    initialMode?: "subscription" | "api" | "advanced",
  ) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onModeChange = vi.fn();
    flushSync(() => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentProviderConnection
            companyId="company-1"
            adapterType={adapterType}
            environmentId="sandbox-env-1"
            canLogin={false}
            localEnvironment
            initialMode={initialMode}
            onModeChange={onModeChange}
            onBack={() => {}}
            onConnected={() => {}}
            testConnection={async () => true}
            advancedConnection={{
              content: <div>Advanced connection picker</div>,
            }}
          />
        </QueryClientProvider>,
      );
    });
    return { onModeChange };
  }

  it("starts a fresh Codex connection on the custom Responses gateway", () => {
    mocks.healthGet.mockResolvedValue({ status: "ok", localAiLoginSupported: false });
    renderWithoutManagedAccount("codex_local");
    expect(host.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe("AdvancedCustom Gateway");
    expect(host.textContent).toContain("Advanced connection picker");
  });

  it("keeps Claude's saved subscription as the default in new agent setup", () => {
    mocks.healthGet.mockResolvedValue({ status: "ok", localAiLoginSupported: false });
    renderWithoutManagedAccount("claude_local");
    expect(host.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe("ClaudeSubscription");
    expect(host.textContent).not.toContain("Advanced connection picker");
  });

  it("honours an explicit initial mode and reports mode changes", () => {
    mocks.healthGet.mockResolvedValue({ status: "ok", localAiLoginSupported: false });
    const { onModeChange } = renderWithoutManagedAccount("codex_local", "subscription");
    expect(host.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe("OpenAISubscription");
    const advanced = Array.from(host.querySelectorAll<HTMLElement>('[role="radio"]')).find(
      (button) => button.textContent?.includes("Advanced"),
    )!;
    flushSync(() => advanced.click());
    expect(onModeChange).toHaveBeenCalledWith("advanced");
    expect(host.textContent).toContain("Advanced connection picker");
  });
});
