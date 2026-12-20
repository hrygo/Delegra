import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  delegraI18nPlugin,
  findDelegraTranslationEdits,
  resolveDelegraDefaultLocale,
  scanDelegraUiSources,
  transformDelegraSource,
} from "../../../.delegra/i18n/vite-plugin.mjs";

const fileName = "/workspace/ui/src/components/Example.tsx";

describe("Delegra build-time display localization", () => {
  it("wraps standalone text and safe accessibility attributes", () => {
    const source = [
      "export function Example() {",
      '  return <button title="Save changes" aria-label="Save changes">Save changes</button>;',
      "}",
    ].join("\n");

    const result = transformDelegraSource(source, fileName);

    expect(result?.code).toContain('import { delegraT as __delegraT } from "@/i18n/delegra";');
    expect(result?.code).toContain(
      'title={__delegraT("Save changes")} aria-label={__delegraT("Save changes")}',
    );
    expect(result?.code).toContain('{__delegraT("Save changes")}</button>');
  });

  it("normalizes formatted JSX text without translating mixed sentences piecemeal", () => {
    const source = [
      "export function Example({ name }: { name: string }) {",
      "  return (",
      "    <div>",
      "      <p>\n        Review this task\n      </p>",
      "      <p>Delete {name} permanently?</p>",
      "    </div>",
      "  );",
      "}",
    ].join("\n");

    const result = findDelegraTranslationEdits(source, fileName);

    expect(result.messages.map((message) => message.source)).toEqual(["Review this task"]);
    expect(result.code).toContain('{__delegraT("Review this task")}');
    expect(result.code).toContain("<p>Delete {name} permanently?</p>");
  });

  it("preserves meaningful inline whitespace", () => {
    const source = [
      "export function Example() {",
      "  return <span> Label </span>;",
      "}",
    ].join("\n");

    expect(findDelegraTranslationEdits(source, fileName).changed).toBe(false);
  });

  it("localizes labels that mix text with decorative icon elements", () => {
    const source = [
      "export function Example() {",
      '  return <button><PlusIcon aria-hidden />New task</button>;',
      "}",
    ].join("\n");

    const result = findDelegraTranslationEdits(source, fileName);

    expect(result.messages.map((message) => message.source)).toEqual(["New task"]);
    expect(result.code).toContain('<PlusIcon aria-hidden />{__delegraT("New task")}</button>');
  });

  it("does not translate data attributes, hrefs, or code samples", () => {
    const source = [
      "export function Example() {",
      '  return <div data-label="Not copy" aria-label="Copy"><a href="/tasks">Open tasks</a><code>Save changes</code></div>;',
      "}",
    ].join("\n");

    const result = findDelegraTranslationEdits(source, fileName);

    expect(result.messages.map((message) => message.source).sort()).toEqual(["Copy", "Open tasks"]);
    expect(result.code).not.toContain('__delegraT("Not copy")');
    expect(result.code).not.toContain('__delegraT("/tasks")');
    expect(result.code).not.toContain('__delegraT("Save changes")');
  });

  it("keeps conditional JSX branches transformable and decodes JSX entities", () => {
    const source = [
      "export function Example({ open }: { open: boolean }) {",
      "  return <nav>{open ? <button title=\"Settings\">Save &amp; exit</button> : null}</nav>;",
      "}",
    ].join("\n");

    const result = findDelegraTranslationEdits(source, fileName);

    expect(result.messages.map((message) => message.source).sort()).toEqual(["Save & exit", "Settings"]);
    expect(result.code).toContain('{__delegraT("Save & exit")}</button>');
    expect(result.code).not.toContain('__delegraT("Save &amp; exit")');
  });

  it("localizes standalone text inside JSX-valued render props", () => {
    const source = [
      "export function Example() {",
      '  return <Panel trailing={<><span>Done</span><button title="Save">Save changes</button></>} />;',
      "}",
    ].join("\n");

    const result = findDelegraTranslationEdits(source, fileName);

    expect(result.messages.map((message) => message.source).sort()).toEqual([
      "Done",
      "Save",
      "Save changes",
    ]);
    expect(result.code).toContain('{__delegraT("Done")}');
    expect(result.code).toContain('title={__delegraT("Save")}');
    expect(result.code).toContain('{__delegraT("Save changes")}</button>');
  });

  it("collects explicit delegraT literals and object display fields from .ts modules", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "delegra-i18n-scan-"));
    fs.mkdirSync(path.join(root, "ui/src/lib"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "ui/src/lib/labels.ts"),
      [
        'export const labels = { label: "Save changes", description: "Edit the widget" };',
        'export const other = delegraT("Open settings");',
        'export const passthrough = { dataKey: "Not display copy" };',
      ].join("\n"),
    );
    try {
      const scan = scanDelegraUiSources(root);
      expect([...scan.manualSources].sort()).toEqual([
        "Edit the widget",
        "Open settings",
        "Save changes",
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not rewrite UI data objects that may feed API payloads", () => {
    const source = [
      "export function Example() {",
      '  const payload = { label: "Settings" };',
      '  return <button onClick={() => fetch("/api/settings", { body: JSON.stringify(payload) })}>Settings</button>;',
      "}",
    ].join("\n");

    const result = findDelegraTranslationEdits(source, fileName);

    expect(result.code).toContain('const payload = { label: "Settings" };');
    expect(result.messages.map((message) => message.source)).toEqual(["Settings"]);
  });

  it("skips tests and design artifacts", () => {
    expect(transformDelegraSource("const x = <button>Save</button>;", "/workspace/ui/src/Example.test.tsx"))
      .toBeNull();
    expect(
      transformDelegraSource(
        "const x = <button>Save</button>;",
        "/workspace/ui/src/artifact-directions/Example.tsx",
      ),
    ).toBeNull();
  });

  it("sets the initial document language without dropping the html element", () => {
    const plugin = delegraI18nPlugin({ defaultLocale: "zh-CN" });
    expect(plugin.transformIndexHtml('<html lang="en" class="dark"><body></body></html>')).toBe(
      '<html lang="zh-CN" class="dark"><body></body></html>',
    );
    expect(plugin.transformIndexHtml("<html><body></body></html>")).toBe(
      '<html lang="zh-CN"><body></body></html>',
    );
  });

  it("keeps production builds Chinese while honoring test and explicit English builds", () => {
    expect(resolveDelegraDefaultLocale("production", {})).toBe("zh-CN");
    expect(resolveDelegraDefaultLocale("production", { NODE_ENV: "test" })).toBe("en");
    expect(
      resolveDelegraDefaultLocale("production", {
        NODE_ENV: "test",
        DELEGRA_DEFAULT_LOCALE: "zh-CN",
      }),
    ).toBe("zh-CN");
    expect(resolveDelegraDefaultLocale("development", {})).toBe("en");
  });
});
