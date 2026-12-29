// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { AuditActionRecord } from "@/api/audit";
import { AuditRow } from "./AuditFeed";

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) => (
    <a href={to} className={className}>{children}</a>
  ),
  useCaseHref: () => (id: string) => `/cases/${id}`,
}));

function auditRecord(overrides: Partial<AuditActionRecord> = {}): AuditActionRecord {
  return {
    id: "activity-1",
    companyId: "company-1",
    actorType: "system",
    actorId: "system",
    action: "heartbeat.output_stale_source_resolved",
    entityType: "heartbeat_run",
    entityId: "run-1",
    agentId: "actor-agent",
    runId: "run-1",
    runAgentId: "run-agent",
    responsibleUserId: null,
    details: null,
    createdAt: "2026-12-29T00:00:00.000Z",
    entity: { issue: null, comment: null, document: null },
    ...overrides,
  };
}

async function renderRow(record: AuditActionRecord) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ul>
        <AuditRow
          record={record}
          agentMap={new Map()}
          userProfileMap={new Map()}
          casesEnabled={false}
        />
      </ul>,
    );
  });
  const cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  return { container, cleanup };
}

describe("AuditRow run link", () => {
  it("prefers the run owner agent id over the acting agent id", async () => {
    const { container, cleanup } = await renderRow(auditRecord());
    try {
      const link = container.querySelector("a");
      expect(link?.textContent).toBe("View run");
      expect(link?.getAttribute("href")).toBe("/agents/run-agent/runs/run-1");
    } finally {
      await cleanup();
    }
  });

  it("falls back to the activity agent id when runAgentId is null or missing", async () => {
    for (const runAgentId of [null, undefined]) {
      const { container, cleanup } = await renderRow(auditRecord({ runAgentId }));
      try {
        expect(container.querySelector("a")?.getAttribute("href"))
          .toBe("/agents/actor-agent/runs/run-1");
      } finally {
        await cleanup();
      }
    }
  });

  it("renders the run link from runAgentId even when the activity agent id is null", async () => {
    const { container, cleanup } = await renderRow(auditRecord({ agentId: null, runAgentId: "run-agent" }));
    try {
      expect(container.querySelector("a")?.getAttribute("href"))
        .toBe("/agents/run-agent/runs/run-1");
    } finally {
      await cleanup();
    }
  });

  it("omits the run link when neither agent id is available", async () => {
    const { container, cleanup } = await renderRow(auditRecord({ agentId: null, runAgentId: null }));
    try {
      expect(container.querySelector("a")).toBeNull();
    } finally {
      await cleanup();
    }
  });
});
