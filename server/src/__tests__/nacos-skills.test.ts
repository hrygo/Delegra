import { afterEach, describe, expect, it, vi } from "vitest";
import { createZipArchive } from "../../../ui/src/lib/zip.js";
import { nacosSkills, verifyNacosPreview } from "../services/nacos-skills.js";

const env = { DELEGRA_NACOS_URL: "https://registry.example/nacos", DELEGRA_NACOS_COMPANY_ID: "one",
  DELEGRA_NACOS_NAMESPACE: "team", DELEGRA_NACOS_USERNAME: "reader", DELEGRA_NACOS_PASSWORD: "mock" };
const entry = { name: "reports", namespaceId: "team", enable: true, labels: { latest: "2" },
  versions: [{ status: "online", version: "2" }, { status: "offline", version: "1" }] };

function mockRegistry(bytes: Uint8Array, item = entry, namespace = "team") {
  const calls: URL[] = [];
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    calls.push(url);
    if (url.pathname.endsWith("/login")) return Response.json({ accessToken: "example" });
    if (url.pathname.endsWith("/namespace/list")) return Response.json({ code: 0, data: [
      { namespace: "team", namespaceShowName: "Team" }, { namespace: "other", namespaceShowName: "Other" },
    ] });
    if (new Headers(init.headers).get("Authorization") !== "Bearer example" || url.searchParams.get("namespaceId") !== namespace) {
      return new Response(null, { status: 403 });
    }
    if (url.pathname.includes("/client/")) return new Response(new Uint8Array(bytes));
    return Response.json({ code: 0, data: url.pathname.endsWith("/list")
      ? { totalCount: 21, pageItems: [item, { ...item, enable: false }] } : item });
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("Nacos company repository", () => {
  it("uses the common company in preference to the legacy Nacos setting", () => {
    const current = { ...env, DELEGRA_COMPANY_ID: "two" };
    expect(nacosSkills("one", current)).toBeNull();
    expect(nacosSkills("two", current)).toBeTruthy();
  });

  it("lists available namespaces, rejects unknown ids and binds previews to the selected namespace", async () => {
    const bytes = createZipArchive({ "SKILL.md": "hello" }, "reports");
    mockRegistry(bytes);
    const spaces = await nacosSkills("one", env)!.namespaces();
    expect(spaces).toMatchObject({ defaultId: "team", items: [{ id: "team", name: "Team" }, { id: "other" }] });
    await expect(nacosSkills("one", env, "hidden")!.list("", 1)).rejects.toThrow(/unavailable/);
    const a = await nacosSkills("one", env, "team")!.download("reports", "2");
    mockRegistry(bytes, { ...entry, namespaceId: "other" }, "other");
    const b = await nacosSkills("one", env, "other")!.download("reports", "2");
    expect(a.key).not.toEqual(b.key);
    expect(() => verifyNacosPreview(a.sha256, b.sha256)).toThrow(/changed/);
  });

  it("binds company and namespace on the server and filters offline versions", async () => {
    const calls = mockRegistry(new Uint8Array());
    expect(nacosSkills("two", env)).toBeNull();
    const registry = nacosSkills("one", env, "team")!;
    expect(await registry.list("reports", 1)).toMatchObject({ more: true, items: [{ versions: ["2"] }] });
    expect(calls.find(url => url.pathname.endsWith("/skills/list"))?.searchParams.get("skillName")).toBe("reports");
    await expect(registry.download("reports", "1")).rejects.toThrow(/not online/);
    expect(calls.some(url => url.pathname.includes("/client/"))).toBe(false);
    mockRegistry(new Uint8Array(), { ...entry, namespaceId: "other" });
    await expect(registry.list("", 1)).rejects.toThrow(/invalid response/);
  });

  it("binds confirmation to the entire package, including supporting files", async () => {
    const registry = nacosSkills("one", env, "team")!;
    const read = (text: string) => {
      mockRegistry(createZipArchive({ "SKILL.md": "hello", "notes.md": text }, "reports"));
      return registry.download("reports", "2");
    };
    const a = await read("first");
    expect(a.paths).toEqual(["SKILL.md", "notes.md"]);
    const b = await read("changed");
    expect(() => verifyNacosPreview(a.sha256, b.sha256)).toThrow(/changed/);
  });

  it("accepts streaming ZIP descriptors", async () => {
    const bytes = Buffer.from(createZipArchive({ "SKILL.md": "hello" }, "reports"));
    const start = bytes.readUInt32LE(bytes.length - 6);
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50);
    bytes.copy(descriptor, 4, 14, 26);
    bytes.fill(0, 14, 26);
    bytes[6] |= 8;
    bytes[start + 8] |= 8;
    bytes.writeUInt32LE(start + 16, bytes.length - 6);
    mockRegistry(Buffer.concat([bytes.subarray(0, start), descriptor, bytes.subarray(start)]));
    expect((await nacosSkills("one", env, "team")!.download("reports", "2")).markdown).toBe("hello");
  });

  it("rejects traversal and multiple skills", async () => {
    for (const path of ["../notes.md", "other/SKILL.md"]) {
      mockRegistry(createZipArchive({ "SKILL.md": "hello", [path]: "extra" }, "reports"));
      await expect(nacosSkills("one", env, "team")!.download("reports", "2")).rejects.toThrow();
    }
  });

  it("still validates paths that would otherwise be skipped as cache artifacts", async () => {
    const item = { ...entry, name: "reports", labels: { latest: "2" }, versions: [{ status: "online", version: "2" }] };
    for (const path of ["../__pycache__/x.pyc", "scripts/__pycache__/skill.md"]) {
      mockRegistry(createZipArchive({ "SKILL.md": "hello", [path]: "extra" }, "reports"), item);
      await expect(nacosSkills("one", env, "team")!.download("reports", "2")).rejects.toThrow();
    }
  });

  it("ignores Python build caches and bytecode while hashing retained files only", async () => {
    const registry = nacosSkills("one", env, "team")!;
    const pyc = (seed: number) => ({
      encoding: "base64" as const,
      data: Buffer.from([0xcb, 0x0d, 0x0d, 0x0a, seed]).toString("base64"),
      contentType: "application/octet-stream",
    });
    const markdown = "---\nname: msp-plat-env\ndescription: Query platform environments\ncontext: root\nallow:\n  - command: \"curl, python3:*\"\n  - Read\n---\n# Environment";
    const readReport = async (cacheSeed: number, script?: string) => {
      const bytes = createZipArchive({
        "SKILL.md": markdown,
        "scripts/env_discovery.py": script ?? "#!/usr/bin/env python3\nprint('ok')\n",
        "scripts/__pycache__/env_discovery.cpython-312.pyc": pyc(cacheSeed),
        "scripts/legacy.pyo": pyc(cacheSeed + 1),
        "scripts/__PYCACHE__/env_discovery.cpython-312.PYC": pyc(cacheSeed + 2),
      }, "msp-plat-env");
      mockRegistry(bytes, { ...entry, name: "msp-plat-env", labels: { latest: "2" }, versions: [{ status: "online", version: "2" }] });
      return registry.download("msp-plat-env", "2");
    };
    const first = await readReport(1);
    expect(first.paths).toEqual(["SKILL.md", "scripts/env_discovery.py"]);
    expect(Object.keys(first.contents)).toEqual(first.paths);
    expect(first.contents["scripts/env_discovery.py"]).toBe("#!/usr/bin/env python3\nprint('ok')\n");
    expect(Object.keys(first.contents).some(path => path.includes("__pycache__") || path.endsWith(".pyo"))).toBe(false);

    const second = await readReport(2);
    expect(second.sha256).toBe(first.sha256);

    const changedScript = await readReport(2, "#!/usr/bin/env python3\nprint('changed')\n");
    expect(changedScript.sha256).not.toBe(first.sha256);

    // A non-cache binary file is still rejected.
    mockRegistry(createZipArchive({
      "SKILL.md": markdown,
      "scripts/payload.bin": pyc(1),
    }, "msp-plat-env"), { ...entry, name: "msp-plat-env", labels: { latest: "2" }, versions: [{ status: "online", version: "2" }] });
    await expect(registry.download("msp-plat-env", "2")).rejects.toThrow(/Only single-skill UTF-8 text packages/);
  });

  it("ignores common cache, build and OS junk across ecosystems", async () => {
    const registry = nacosSkills("one", env, "team")!;
    const item = { ...entry, name: "reports", labels: { latest: "2" }, versions: [{ status: "online", version: "2" }] };
    const markdown = "---\nname: reports\ndescription: Prepare reports\n---\n# Reports";
    const kept = {
      "SKILL.md": markdown,
      "references/guide.md": "# Guide",
      "scripts/run.sh": "#!/bin/sh\necho ok\n",
      "scripts/tool.js": "console.log('ok')\n",
    };
    const junk = {
      ".DS_Store": "junk",
      "Thumbs.db": "junk",
      "desktop.ini": "junk",
      "scripts/.pytest_cache/README.md": "junk",
      ".mypy_cache/x.json": "{}",
      ".ruff_cache/x": "junk",
      ".tox/x": "junk",
      ".nox/x": "junk",
      "pkg.egg-info/PKG-INFO": "junk",
      ".venv/x": "junk",
      "venv/x": "junk",
      ".ipynb_checkpoints/a.ipynb": "junk",
      "node_modules/pkg/index.js": "junk",
      "NODE_MODULES/pkg/index.js": "junk",
      ".npm/x": "junk",
      ".pnpm-store/x": "junk",
      ".cache/x": "junk",
      ".next/x": "junk",
      ".nuxt/x": "junk",
      ".turbo/x": "junk",
      ".parcel-cache/x": "junk",
      ".svelte-kit/x": "junk",
      ".git/config": "junk",
      ".svn/x": "junk",
      ".hg/x": "junk",
      "__MACOSX/._SKILL.md": "junk",
      ".idea/x": "junk",
      ".vscode/settings.json": "{}",
      "Foo.class": "junk",
      ".gradle/x": "junk",
      "target/debug/x": "junk",
      ".eslintcache": "junk",
      ".coverage": "junk",
      "tmp.swp": "junk",
      "backup~": "junk",
    };
    const read = (extra: Record<string, string> = {}) => {
      mockRegistry(createZipArchive({ ...kept, ...junk, ...extra }, "reports"), item);
      return registry.download("reports", "2");
    };
    const first = await read();
    expect(first.paths).toEqual(["SKILL.md", "references/guide.md", "scripts/run.sh", "scripts/tool.js"]);
    expect(Object.keys(first.contents)).toEqual(first.paths);
    expect(first.paths.some((path) => path.includes("__pycache__"))).toBe(false);

    // Changing ignored junk or adding another case variant does not change the package digest.
    const changedJunk = await read({ ".DS_Store": "different", "target/debug/x": "changed", "OTHER.PYC": "junk" });
    expect(changedJunk.paths).toEqual(first.paths);
    expect(changedJunk.sha256).toBe(first.sha256);
  });
});
