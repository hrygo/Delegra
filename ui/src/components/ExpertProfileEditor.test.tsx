// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { PromptsTab } from "../pages/AgentDetail";

const mockAgentsApi = vi.hoisted(() => ({
  update: vi.fn(),
  instructionsBundle: vi.fn(),
  instructionCandidates: vi.fn(async () => []),
  updateInstructionsBundle: vi.fn(),
  instructionsFile: vi.fn(),
}));
const mockPushToast = vi.hoisted(() => vi.fn());

vi.mock("../api/agents", () => ({ agentsApi: mockAgentsApi }));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", companies: [], selectedCompany: null }),
}));
vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false, setSidebarOpen: vi.fn() }),
}));
vi.mock("../context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: mockPushToast, dismissToast: vi.fn(), clearToasts: vi.fn() }),
}));
vi.mock("../adapters/use-adapter-capabilities", () => ({
  useAdapterCapabilities: () => () => ({
    supportsInstructionsBundle: true,
    supportsSkills: true,
    supportsLocalAgentJwt: true,
    requiresMaterializedRuntimeSkills: false,
    supportsAcp: true,
  }),
}));
vi.mock("./MarkdownEditor", () => ({
  MarkdownEditor: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
    <textarea aria-label="Markdown" value={value} onChange={(event) => onChange(event.currentTarget.value)} />
  ),
}));

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-1",
    companyId: "company-1",
    name: "Cody",
    urlKey: "cody",
    role: "general",
    title: "Platform Expert",
    icon: null,
    status: "idle",
    reportsTo: null,
    capabilities: null,
    adapterType: "codex_local",
    adapterConfig: {},
    runtimeConfig: {},
    defaultEnvironmentId: null,
    contextMode: "thin",
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    permissions: {},
    lastHeartbeatAt: null,
    metadata: { customKey: "keep-me", toolScope: ["read_file"] },
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  } as Agent;
}

const roots: Array<ReturnType<typeof createRoot>> = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

function setFieldValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = element instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

function bundleResponse() {
  return {
    mode: "managed",
    rootPath: "",
    managedRootPath: "/tmp/agent-instructions",
    entryFile: "AGENTS.md",
    files: [],
    warnings: [],
    legacyPromptTemplateActive: false,
    legacyBootstrapPromptTemplateActive: false,
  };
}

async function renderPromptsTab(agent: Agent) {
  mockAgentsApi.instructionsBundle.mockResolvedValue(bundleResponse());
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const callbacks = {
    onDirtyChange: vi.fn(),
    onSaveActionChange: vi.fn(),
    onCancelActionChange: vi.fn(),
    onSavingChange: vi.fn(),
    onSaved: vi.fn(),
  };
  const render = async (nextAgent: Agent) => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <PromptsTab agent={nextAgent} companyId="company-1" {...callbacks} />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
  };
  await render(agent);
  await vi.waitFor(() => expect(container.textContent).toContain("Expert profile"));
  await vi.waitFor(() => expect(container.textContent).toContain("Files"));
  const latestAction = (mock: ReturnType<typeof vi.fn>) => {
    const calls = mock.mock.calls;
    return calls.length ? (calls[calls.length - 1]![0] as (() => void) | null) : null;
  };
  return {
    container,
    callbacks,
    rerender: render,
    latestDirty: () => {
      const calls = callbacks.onDirtyChange.mock.calls;
      return calls.length ? Boolean(calls[calls.length - 1]![0]) : false;
    },
    latestSave: () => latestAction(callbacks.onSaveActionChange),
    latestCancel: () => latestAction(callbacks.onCancelActionChange),
  };
}

async function pressKey(element: HTMLElement, key: string, options: KeyboardEventInit = {}) {
  await act(async () => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...options }));
  });
}

async function blurElement(element: HTMLElement) {
  await act(async () => {
    element.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
}

describe("identity page expert profile editor", () => {
  it("renders the three expert fields above instructions without a card preview", async () => {
    const { container } = await renderPromptsTab(makeAgent());
    const text = container.textContent ?? "";
    expect(text).toContain("Expert profile");
    expect(text).toContain("Expert introduction");
    expect(text).toContain("Capability tags");
    expect(text).toContain("Visible to employees");
    expect(text).not.toContain("员工端专家卡片预览");
    expect(container.querySelector('[aria-label="Employee card preview"]')).toBeNull();
    expect(text.indexOf("Expert profile")).toBeLessThan(text.indexOf("Files"));
    expect(container.querySelector('textarea[aria-label="Expert introduction"]')).not.toBeNull();
    expect(container.querySelector('input[aria-label="Capability tags"]')).not.toBeNull();
    expect(container.querySelector('button[role="switch"][aria-label="Visible to employees"]')).not.toBeNull();
  });

  it("participates in page dirty/save/cancel and saves merged metadata through PATCH", async () => {
    const agent = makeAgent();
    mockAgentsApi.update.mockResolvedValue({
      ...agent,
      capabilities: "Builds reliable platform tools",
      metadata: {
        customKey: "keep-me",
        toolScope: ["read_file"],
        capabilityTags: ["ops"],
        disclosureState: "restricted",
      },
    });
    const { container, callbacks, latestDirty, latestSave, latestCancel } = await renderPromptsTab(agent);
    expect(latestDirty()).toBe(false);
    expect(latestSave()).toBeNull();
    expect(latestCancel()).toBeNull();

    const introduction = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Expert introduction"]')!;
    const tagInput = container.querySelector<HTMLInputElement>('input[aria-label="Capability tags"]')!;
    const visibility = container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Visible to employees"]')!;
    await act(async () => setFieldValue(introduction, "Builds reliable platform tools"));
    expect(latestDirty()).toBe(true);
    expect(latestSave()).not.toBeNull();
    expect(latestCancel()).not.toBeNull();
    expect(container.textContent).toContain("Unsaved profile changes");

    await act(async () => setFieldValue(tagInput, "k8s"));
    await pressKey(tagInput, "Enter");
    await act(async () => setFieldValue(tagInput, "ops"));
    await pressKey(tagInput, "Enter");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Remove tag k8s"]')!.click();
    });
    await act(async () => visibility.click());

    // Page cancel discards expert profile edits as well as any pending tag input.
    await act(async () => {
      latestCancel()?.();
    });
    expect(latestDirty()).toBe(false);
    expect(latestSave()).toBeNull();
    expect(introduction.value).toBe("");
    expect(tagInput.value).toBe("");
    expect(container.querySelector('button[aria-label="Remove tag ops"]')).toBeNull();
    expect(visibility.getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).not.toContain("Unsaved profile changes");

    await act(async () => setFieldValue(introduction, "Builds reliable platform tools"));
    await act(async () => setFieldValue(tagInput, "ops"));
    expect(latestDirty()).toBe(true);
    await act(async () => visibility.click());
    await act(async () => {
      latestSave()?.();
    });
    await vi.waitFor(() => expect(mockAgentsApi.update).toHaveBeenCalledTimes(1));
    expect(mockAgentsApi.update).toHaveBeenCalledWith("agent-1", {
      capabilities: "Builds reliable platform tools",
      metadata: {
        customKey: "keep-me",
        toolScope: ["read_file"],
        capabilityTags: ["ops"],
        disclosureState: "restricted",
      },
    }, "company-1");
    await vi.waitFor(() => expect(latestDirty()).toBe(false));
    expect(latestSave()).toBeNull();
    expect(tagInput.value).toBe("");
    expect(container.querySelector('button[aria-label="Remove tag ops"]')).not.toBeNull();
    expect(mockPushToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Agent saved", tone: "success" }));
    expect(callbacks.onSaved).toHaveBeenCalled();
  });

  it("supports Chinese comma and newline separators, ignores IME Enter, and flushes on blur", async () => {
    const { container, latestDirty } = await renderPromptsTab(makeAgent());
    const tagInput = container.querySelector<HTMLInputElement>('input[aria-label="Capability tags"]')!;

    await act(async () => setFieldValue(tagInput, "后端，前端"));
    expect(container.querySelector('button[aria-label="Remove tag 后端"]')).not.toBeNull();
    expect(tagInput.value).toBe("前端");
    await blurElement(tagInput);
    expect(container.querySelector('button[aria-label="Remove tag 前端"]')).not.toBeNull();
    expect(tagInput.value).toBe("");

    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { getData: () => "a\nb" },
    });
    await act(async () => {
      tagInput.dispatchEvent(pasteEvent);
    });
    expect(container.querySelector('button[aria-label="Remove tag a"]')).not.toBeNull();
    expect(tagInput.value).toBe("b");
    await pressKey(tagInput, "Enter");
    expect(container.querySelector('button[aria-label="Remove tag b"]')).not.toBeNull();
    expect(tagInput.value).toBe("");

    await act(async () => setFieldValue(tagInput, "k8s"));
    await pressKey(tagInput, "Enter", { isComposing: true });
    expect(tagInput.value).toBe("k8s");
    expect(container.querySelector('button[aria-label="Remove tag k8s"]')).toBeNull();
    await pressKey(tagInput, "Enter");
    expect(container.querySelector('button[aria-label="Remove tag k8s"]')).not.toBeNull();
    expect(tagInput.value).toBe("");

    await act(async () => setFieldValue(tagInput, "blur-tag"));
    expect(latestDirty()).toBe(true);
    await blurElement(tagInput);
    expect(container.querySelector('button[aria-label="Remove tag blur-tag"]')).not.toBeNull();
    expect(tagInput.value).toBe("");
  });

  it("blocks growing the introduction past 500 characters while allowing historical long values to shrink", async () => {
    const longCapabilities = "x".repeat(600);
    const { container } = await renderPromptsTab(makeAgent({ capabilities: longCapabilities }));
    const introduction = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Expert introduction"]')!;
    expect(introduction.value).toBe(longCapabilities);
    expect(container.textContent).toContain("600/500");
    await act(async () => setFieldValue(introduction, longCapabilities + "y"));
    expect(introduction.value).toBe(longCapabilities);
    expect(container.textContent).toContain("最多 500 个字符");
    await act(async () => setFieldValue(introduction, "x".repeat(599)));
    expect(introduction.value).toBe("x".repeat(599));
  });

  it("retains invalid tag input with an error, blocks save, and clears the draft on cancel", async () => {
    const { container, latestSave, latestCancel, latestDirty } = await renderPromptsTab(makeAgent());
    const tagInput = container.querySelector<HTMLInputElement>('input[aria-label="Capability tags"]')!;
    const tooLong = "x".repeat(25);
    await act(async () => setFieldValue(tagInput, tooLong));
    await pressKey(tagInput, "Enter");
    expect(tagInput.value).toBe(tooLong);
    expect(container.textContent).toContain("每个标签最多 24 个字符");
    expect(container.querySelector(`button[aria-label="Remove tag ${tooLong}"]`)).toBeNull();
    expect(latestSave()).not.toBeNull();

    await act(async () => {
      latestSave()?.();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockAgentsApi.update).not.toHaveBeenCalled();
    expect(tagInput.value).toBe(tooLong);
    expect(container.textContent).toContain("每个标签最多 24 个字符");

    await act(async () => {
      latestCancel()?.();
    });
    expect(tagInput.value).toBe("");
    expect(container.textContent).not.toContain("每个标签最多 24 个字符");
    expect(latestDirty()).toBe(false);

    mockAgentsApi.update.mockResolvedValue({
      ...makeAgent(),
      metadata: { customKey: "keep-me", toolScope: ["read_file"], capabilityTags: ["go"] },
    });
    await act(async () => setFieldValue(tagInput, "go"));
    await blurElement(tagInput);
    await act(async () => {
      latestSave()?.();
    });
    await vi.waitFor(() => expect(mockAgentsApi.update).toHaveBeenCalledTimes(1));
    expect(mockAgentsApi.update).toHaveBeenCalledWith("agent-1", {
      metadata: {
        customKey: "keep-me",
        toolScope: ["read_file"],
        capabilityTags: ["go"],
      },
    }, "company-1");
  });

  it("syncs external refresh when clean, preserves active drafts, cancels to latest server state, and resets on agent change", async () => {
    const initial = makeAgent({ capabilities: "Initial", metadata: { capabilityTags: ["a"] } });
    const refreshed = makeAgent({
      capabilities: "Refreshed",
      metadata: { capabilityTags: ["b"], disclosureState: "restricted" },
    });
    const { container, rerender, latestDirty, latestCancel } = await renderPromptsTab(initial);
    const introduction = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Expert introduction"]')!;
    const visibility = container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Visible to employees"]')!;
    expect(introduction.value).toBe("Initial");
    expect(container.querySelector('button[aria-label="Remove tag a"]')).not.toBeNull();

    await rerender(refreshed);
    expect(introduction.value).toBe("Refreshed");
    expect(container.querySelector('button[aria-label="Remove tag b"]')).not.toBeNull();
    expect(visibility.getAttribute("aria-checked")).toBe("false");

    await act(async () => setFieldValue(introduction, "Local draft"));
    expect(latestDirty()).toBe(true);
    await rerender(makeAgent({
      capabilities: "External while dirty",
      metadata: { capabilityTags: ["c"], disclosureState: "available" },
    }));
    expect(introduction.value).toBe("Local draft");
    expect(container.querySelector('button[aria-label="Remove tag b"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Remove tag c"]')).toBeNull();

    // Cancelling falls back to the latest persisted agent, not the stale pre-refresh snapshot.
    await rerender(makeAgent({
      capabilities: "Latest server",
      metadata: { capabilityTags: ["latest"] },
    }));
    expect(introduction.value).toBe("Local draft");
    await act(async () => {
      latestCancel()?.();
    });
    expect(introduction.value).toBe("Latest server");
    expect(container.querySelector('button[aria-label="Remove tag latest"]')).not.toBeNull();
    expect(visibility.getAttribute("aria-checked")).toBe("true");
    expect(latestDirty()).toBe(false);

    await act(async () => setFieldValue(introduction, "Dirty for old agent"));
    expect(latestDirty()).toBe(true);
    await rerender(makeAgent({
      id: "agent-2",
      urlKey: "other",
      capabilities: "Other agent",
      metadata: { capabilityTags: ["z"] },
    }));
    await vi.waitFor(() => expect(introduction.value).toBe("Other agent"));
    expect(container.querySelector('button[aria-label="Remove tag z"]')).not.toBeNull();
    expect(latestDirty()).toBe(false);
  });
});
