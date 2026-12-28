import { createHash } from "node:crypto";
import { readZipArchive } from "@paperclipai/shared/portability-zip";
import { badRequest, conflict, HttpError, notFound } from "../errors.js";

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,127}$/;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const invalid = () => new HttpError(502, "Nacos returned an invalid response or is unavailable.");

// Cache/build/OS metadata that developers commonly leave in a skill folder.
// Only well-known non-source artifacts are ignored; anything else that is not
// UTF-8 text (for example an unexpected binary payload) is still rejected.
const IGNORED_SKILL_DIRECTORY_NAMES = new Set([
  // Python tooling
  "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".nox",
  ".venv", "venv", ".ipynb_checkpoints",
  // Node / frontend tooling
  "node_modules", ".npm", ".pnpm-store", ".cache", ".next", ".nuxt", ".turbo",
  ".parcel-cache", ".svelte-kit", ".angular", ".astro",
  // VCS, OS and editor metadata
  ".git", ".svn", ".hg", "__macosx", ".idea", ".vscode",
  // JVM / native build output
  ".gradle", "target",
]);
const IGNORED_SKILL_DIRECTORY_SUFFIXES = [".egg-info"];
const IGNORED_SKILL_FILE_NAMES = new Set([
  ".ds_store", "thumbs.db", "desktop.ini", ".eslintcache", ".stylelintcache", ".coverage",
]);
const IGNORED_SKILL_FILE_SUFFIXES = [".pyc", ".pyo", ".class", ".swp", ".swo"];

function isIgnoredSkillCacheArtifact(path: string): boolean {
  const segments = path.split("/").map((segment) => segment.toLowerCase());
  if (segments.slice(0, -1).some((segment) =>
    IGNORED_SKILL_DIRECTORY_NAMES.has(segment)
    || IGNORED_SKILL_DIRECTORY_SUFFIXES.some((suffix) => segment.endsWith(suffix)))) return true;
  const fileName = segments[segments.length - 1] ?? "";
  return IGNORED_SKILL_FILE_NAMES.has(fileName)
    || IGNORED_SKILL_FILE_SUFFIXES.some((suffix) => fileName.endsWith(suffix))
    || fileName.endsWith("~");
}

export interface NacosPackage {
  namespaceId: string;
  key: string;
  name: string;
  version: string;
  sha256: string;
  paths: string[];
  markdown: string;
  contents: Record<string, string>;
}

export function nacosSkills(companyId: string, env = process.env, selected?: unknown) {
  const configuredCompany = env.DELEGRA_COMPANY_ID?.trim() || env.DELEGRA_NACOS_COMPANY_ID?.trim();
  if (!env.DELEGRA_NACOS_URL || !configuredCompany || companyId !== configuredCompany) return null;
  if (selected !== undefined && (typeof selected !== "string" || !identifier.test(selected))) {
    throw badRequest("Invalid Nacos namespace");
  }
  const namespaceId = typeof selected === "string" ? selected : undefined;
  const base = URL.parse(env.DELEGRA_NACOS_URL);
  if (!base) throw invalid();
  if (!["https:", "http:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw invalid();
  const prefix = base.href.replace(/\/+$/, "");
  const signal = AbortSignal.timeout(20000);
  let token = "";
  async function request(path: string, query: Record<string, string>, body?: URLSearchParams) {
    const url = new URL(prefix + "/v3/" + path);
    url.search = new URLSearchParams(query).toString();
    try {
      const response = await fetch(url, {
        method: body ? "POST" : "GET", body, signal, redirect: "error",
        headers: token ? { Authorization: "Bearer " + token } : {},
      });
      if (!response.ok || !response.body) throw invalid();
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if ((size += value.length) > 10 * 1024 * 1024) {
          await reader.cancel();
          throw invalid();
        }
        chunks.push(value);
      }
      return Buffer.concat(chunks);
    } catch { throw invalid(); }
  }
  async function json(path: string, query: Record<string, string>, body?: URLSearchParams) {
    try { return JSON.parse((await request(path, query, body)).toString("utf8")); }
    catch { throw invalid(); }
  }
  async function authenticate() {
    const username = env.DELEGRA_NACOS_USERNAME;
    const password = env.DELEGRA_NACOS_PASSWORD;
    if (!username && !password) return;
    if (!username || !password) throw invalid();
    const login = await json("auth/user/login", {}, new URLSearchParams({ username, password }));
    if (typeof login?.accessToken !== "string" || !login.accessToken) throw invalid();
    token = login.accessToken;
  }
  async function namespaces() {
    await authenticate();
    const result = await json("admin/core/namespace/list", {});
    if (result?.code !== 0 || !Array.isArray(result.data)) throw invalid();
    const options = new Map<string, string>();
    for (const item of result.data) {
      if (typeof item?.namespace !== "string") continue;
      const id = item.namespace || "public";
      if (!identifier.test(id)) continue;
      const title = typeof item.namespaceShowName === "string" ? item.namespaceShowName.trim() : "";
      options.set(id, title || id);
    }
    const items = Array.from(options, ([id, name]) => ({ id, name }));
    const preferred = env.DELEGRA_NACOS_NAMESPACE;
    return { items, defaultId: preferred && options.has(preferred) ? preferred : items[0]?.id ?? null };
  }
  async function checkNamespace() {
    if (!namespaceId) throw badRequest("Select a Nacos namespace");
    const { items } = await namespaces();
    if (!items.some(item => item.id === namespaceId)) throw notFound("Nacos namespace unavailable");
    return namespaceId;
  }
  async function detail(name: string) {
    const res = await json("admin/ai/skills", { namespaceId: namespaceId!, skillName: name });
    const item = res?.data;
    if (res?.code !== 0 || item?.name !== name || (item.namespaceId != null && item.namespaceId !== namespaceId)) throw invalid();
    if (item.enable !== true || !Array.isArray(item.versions)) return null;
    const versions = item.versions.flatMap((v: { status?: string; version?: string }) =>
      v?.status === "online" && typeof v.version === "string" && identifier.test(v.version) ? [v.version] : []) as string[];
    const latest = item.labels?.latest;
    if (typeof latest !== "string" || !versions.includes(latest)) return null;
    return { name, latest, versions, description: typeof item.description === "string" ? item.description.slice(0, 2000) : "",
      key: "nacos/" + digest(prefix + "/" + namespaceId).slice(0, 16) + "/" + digest(name).slice(0, 20) };
  }
  async function list(q: string, page: number) {
    if (q.length > 128 || !Number.isSafeInteger(page) || page < 1 || page > 10000) throw badRequest("Invalid Nacos search");
    await checkNamespace();
    const res = await json("admin/ai/skills/list", { namespaceId: namespaceId!, skillName: q, search: "blur", pageNo: String(page), pageSize: "20" });
    const entries = res?.data?.pageItems;
    if (res?.code !== 0 || !Array.isArray(entries) || entries.length > 20) throw invalid();
    const names: string[] = [];
    for (const item of entries) {
      if (item?.enable !== true || typeof item.name !== "string" || !identifier.test(item.name)) continue;
      if (item.namespaceId != null && item.namespaceId !== namespaceId) throw invalid();
      names.push(item.name);
    }
    const items = [];
    for (let i = 0; i < names.length; i += 4) {
      const group = await Promise.all(names.slice(i, i + 4).map(detail));
      items.push(...group.filter(v => v !== null));
    }
    return { items, more: page * 20 < res.data.totalCount };
  }
  async function download(name: string, version: string): Promise<NacosPackage> {
    if (!identifier.test(name) || !identifier.test(version)) throw badRequest("Invalid Nacos skill or version");
    const selectedId = await checkNamespace();
    const info = await detail(name);
    if (!info?.versions.includes(version)) throw notFound("Skill version is not online");
    const bytes = await request("client/ai/skills", { namespaceId: namespaceId!, name, version });
    const { files, rootPath } = await readZipArchive(bytes, { skillPackage: true, maxEntryDecompressedBytes: 2 << 20, maxTotalDecompressedBytes: 10 << 20 })
      .catch(() => { throw badRequest("Unsupported or invalid Nacos ZIP package"); });
    if (rootPath && rootPath !== name) throw badRequest("Unexpected skill package directory");
    const allPaths = Object.keys(files).sort();
    // Validate every archive path before deciding whether it is ignorable, so a
    // dangerous cache path can never bypass the package safety checks.
    for (const path of allPaths) {
      if (/(^|\/)\.\.?(\/|$)|^\/|[:\\]/.test(path)
        || (path !== "SKILL.md" && /(^|\/)skill\.md$/i.test(path))) {
        throw badRequest("Only single-skill UTF-8 text packages with portable paths are supported");
      }
    }
    const paths = allPaths.filter((path) => !isIgnoredSkillCacheArtifact(path));
    const contents: Record<string, string> = Object.create(null);
    if (!paths.length || paths.length > 500
      || typeof files["SKILL.md"] !== "string" || !files["SKILL.md"].trim()) {
      throw badRequest("Expected a single skill with a root SKILL.md");
    }
    const hash = createHash("sha256");
    hash.update(JSON.stringify([info.key, version]));
    for (const path of paths) {
      const value = files[path];
      if (typeof value !== "string" || value.includes("\0")) {
        throw badRequest("Only single-skill UTF-8 text packages with portable paths are supported");
      }
      contents[path] = value;
      hash.update(JSON.stringify([path, digest(value)]));
    }
    const sha256 = hash.digest("hex");
    return { key: info.key, namespaceId: selectedId, name, version, sha256, paths, markdown: contents["SKILL.md"], contents };
  }
  return { namespaces, list, download, source: namespaceId ? prefix + "/" + namespaceId : prefix };
}

export function verifyNacosPreview(actual: string, expected: unknown) {
  if (actual !== expected) throw conflict("Skill changed since preview. Preview again before installing.");
}
