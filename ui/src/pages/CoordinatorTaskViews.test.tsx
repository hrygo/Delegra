// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BrowserRouter } from "@/lib/router";
import { CoordinatorTaskViews } from "./CoordinatorTaskViews";

const scope = vi.hoisted(() => ({ loaded: false }));
const noop = vi.hoisted(() => vi.fn());

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-a" }),
}));
vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: noop }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: noop }),
}));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ loaded: scope.loaded, userId: "user-a" }),
}));
vi.mock("@/components/TaskViewsMenu", () => ({
  TaskViewsMenu: () => <button type="button">Views</button>,
}));
vi.mock("./Inbox", () => ({
  Inbox: () => <div>inbox</div>,
}));

async function renderAt(path: string, loaded: boolean) {
  window.history.replaceState(null, "", path);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = () => root.render(
    <QueryClientProvider client={client}>
      <BrowserRouter>
        <TooltipProvider>
          <CoordinatorTaskViews />
        </TooltipProvider>
      </BrowserRouter>
    </QueryClientProvider>,
  );
  scope.loaded = loaded;
  await act(async () => render());
  return {
    rerender: async (nextLoaded: boolean) => {
      scope.loaded = nextLoaded;
      await act(async () => render());
    },
    cleanup: async () => {
      await act(async () => root.unmount());
      client.clear();
      container.remove();
    },
  };
}

it("does not replace an in-flight navigation while resolving the initial task view", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
  const view = await renderAt("/REA/issues", false);

  try {
    window.history.pushState(null, "", "/REA/cases");
    await view.rerender(true);
    expect(window.location.pathname + window.location.search).toBe("/REA/cases");
  } finally {
    await view.cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});

it("still writes the canonical task view when the task route is current", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
  const view = await renderAt("/REA/issues", true);

  try {
    await act(async () => {});
    expect(window.location.pathname + window.location.search).toBe("/REA/issues?view=all");
  } finally {
    await view.cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
