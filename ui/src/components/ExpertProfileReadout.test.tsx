// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
import { AgentProperties } from "./AgentProperties";
import { ExpertProfileReadout } from "./ExpertProfileReadout";

vi.mock("@/api/agents", () => ({ agentsApi: { list: vi.fn(async () => []) } }));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-1",
    companyId: "company-1",
    name: "Cody",
    role: "general",
    title: "Platform Expert",
    icon: null,
    status: "idle",
    reportsTo: null,
    capabilities: "Builds reliable platform tools",
    adapterType: "codex_local",
    adapterConfig: {},
    runtimeConfig: {},
    defaultEnvironmentId: null,
    contextMode: "thin",
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    permissions: {},
    lastHeartbeatAt: null,
    metadata: { capabilityTags: ["k8s", "go"], disclosureState: "available", customKey: "keep-me" },
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  } as Agent;
}

const roots: Array<ReturnType<typeof createRoot>> = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = "";
});

async function render(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
  return container;
}

describe("expert profile read-only display", () => {
  it("shows introduction, capability tags and visible status in the profile readout", async () => {
    const container = await render(<ExpertProfileReadout agent={makeAgent()} />);
    expect(container.textContent).toContain("Expert introduction");
    expect(container.textContent).toContain("Builds reliable platform tools");
    expect(container.textContent).toContain("Capability tags");
    expect(container.textContent).toContain("k8s");
    expect(container.textContent).toContain("go");
    expect(container.textContent).toContain("Visible to employees: Available");
  });

  it("marks restricted experts as not shown to employees", async () => {
    const container = await render(<ExpertProfileReadout agent={makeAgent({
      metadata: { disclosureState: "restricted" },
    })} />);
    expect(container.textContent).toContain("Restricted — not shown to employees");
  });

  it("shows the same fields in AgentProperties", async () => {
    const container = await render(<AgentProperties agent={makeAgent()} />);
    expect(container.textContent).toContain("Expert introduction");
    expect(container.textContent).toContain("Builds reliable platform tools");
    expect(container.textContent).toContain("Capability tags");
    expect(container.textContent).toContain("k8s");
    expect(container.textContent).toContain("Visible to employees");
    expect(container.textContent).toContain("Available");
  });

  it("marks restricted experts in AgentProperties", async () => {
    const container = await render(<AgentProperties agent={makeAgent({
      metadata: { disclosureState: "restricted", capabilityTags: [] },
    })} />);
    expect(container.textContent).toContain("Restricted — not shown to employees");
    expect(container.textContent).toContain("None");
  });

  it("shows missing and stale disclosure states truthfully without calling them available", async () => {
    for (const state of ["missing", "stale"] as const) {
      const container = await render(<ExpertProfileReadout agent={makeAgent({
        metadata: { disclosureState: state, capabilityTags: ["k8s"] },
      })} />);
      expect(container.textContent).toContain(`${state === "missing" ? "Missing" : "Stale"} — employees see no expert introduction`);
      expect(container.textContent).not.toContain("Visible to employees: Available");
      expect(container.textContent).toContain("Builds reliable platform tools");
    }
    const properties = await render(<AgentProperties agent={makeAgent({
      metadata: { disclosureState: "missing" },
    })} />);
    expect(properties.textContent).toContain("Missing — employees see no expert introduction");
  });

  it("keeps empty capability strings distinct from title fallback in the readout", async () => {
    const container = await render(<ExpertProfileReadout agent={makeAgent({
      capabilities: "",
      metadata: {},
    })} />);
    expect(container.textContent).toContain("Empty string");
    expect(container.textContent).not.toContain("Platform Expert");
    expect(container.textContent).toContain("Missing — employees see no expert introduction");
  });
});
