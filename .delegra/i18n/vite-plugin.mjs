import fs from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";

const SAFE_ATTRIBUTES = new Set([
  "alt",
  "aria-description",
  "aria-label",
  "aria-valuetext",
  "badgeLabel",
  "contentLabel",
  "description",
  "emptyMessage",
  "helperText",
  "heading",
  "label",
  "message",
  "placeholder",
  "searchLabel",
  "subtitle",
  "title",
  "tooltip",
]);

const SKIP_ELEMENTS = new Set(["code", "pre", "script", "style", "textarea"]);
// Object fields that hold display copy. Shared components translate these at
// render time, so their literals must be valid catalog sources even when they
// live in `.ts` data tables rather than JSX text.
const DISPLAY_PROPERTY_KEYS = new Set([
  "ariaLabel",
  "badgeLabel",
  "description",
  "emptyMessage",
  "heading",
  "helperText",
  "hint",
  "label",
  "message",
  "placeholder",
  "textBadge",
  "title",
  "tooltip",
]);
const INLINE_ELEMENTS = new Set([
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "cite",
  "code",
  "data",
  "dfn",
  "em",
  "i",
  "kbd",
  "mark",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "time",
  "u",
  "var",
]);

const EXCLUDED_PATH_PATTERNS = [
  /\/ui\/src\/(?:artifact-directions|fixtures|storybook)\//,
  /\/ui\/src\/pages\/DesignGuide\.tsx$/,
  /\.(?:test|stories)\.(?:ts|tsx)$/,
];

function normalizedPath(filePath) {
  return filePath.split("?", 1)[0].replaceAll("\\", "/");
}

export function shouldTransformDelegraFile(filePath) {
  const normalized = normalizedPath(filePath);
  return normalized.includes("/ui/src/") && normalized.endsWith(".tsx")
    && !EXCLUDED_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

function shouldScanDelegraManualFile(filePath) {
  const normalized = normalizedPath(filePath);
  return normalized.includes("/ui/src/") && /\.(?:ts|tsx)$/.test(normalized)
    && !EXCLUDED_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

const NAMED_ENTITIES = {
  amp: "&",
  apos: "'",
  gt: ">",
  hellip: "…",
  ldquo: "“",
  lsquo: "‘",
  lt: "<",
  mdash: "—",
  middot: "·",
  nbsp: "\u00a0",
  ndash: "–",
  quot: '"',
  rdquo: "”",
  rsquo: "’",
  times: "×",
};

function decodeJsxEntities(value) {
  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]+);/gi, (match, entity) => {
    const key = entity.toLowerCase();
    if (key.startsWith("#x")) {
      const codePoint = Number.parseInt(key.slice(2), 16);
      return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match;
    }
    if (key.startsWith("#")) {
      const codePoint = Number.parseInt(key.slice(1), 10);
      return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match;
    }
    return NAMED_ENTITIES[key] ?? match;
  });
}

function normalizeJsxText(value) {
  const lines = decodeJsxEntities(value).replace(/\r\n?/g, "\n").split("\n");
  let result = "";
  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index].replace(/\t/g, " ");
    if (index > 0) line = line.trimStart();
    if (index < lines.length - 1) line = line.trimEnd();
    if (!line) continue;
    if (result && !result.endsWith(" ")) result += " ";
    result += line;
  }
  return result.trim();
}

function isDisplayCopy(value) {
  if (value.length < 2 || value.length > 500) return false;
  if (!/[A-Za-z]{2}/.test(value) || !/[a-z]{2}/.test(value)) return false;
  if (/^(?:https?:\/\/|mailto:|[a-z]+-[a-z-]+$)/i.test(value)) return false;
  if (/^[A-Z0-9_.:/ -]+$/.test(value)) return false;
  if (/&(?:#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]+);/i.test(value)) return false;
  return true;
}

function elementName(name) {
  if (!name) return "";
  if (name.type === "JSXIdentifier") return name.name;
  if (name.type === "JSXMemberExpression") return `${elementName(name.object)}.${elementName(name.property)}`;
  if (name.type === "JSXNamespacedName") return `${name.namespace.name}:${name.name.name}`;
  return "";
}

function isEmptyExpression(child) {
  return child.type === "JSXExpressionContainer" && child.expression?.type === "JSXEmptyExpression";
}

// Icon-only elements render no copy of their own. When a JSX element mixes
// text with decorative children like `<PlusIcon /> New task`, the text is still
// a standalone label and safe to localize. Longer mixed sentences such as
// `Delete {name} permanently?` keep their per-child fallback behavior.
function isDecorativeJsxChild(node) {
  if (!node || (node.type !== "JSXElement" && node.type !== "JSXFragment")) return false;
  for (const child of node.children ?? []) {
    if (child.type === "JSXText") {
      if (normalizeJsxText(child.value).length > 0) return false;
    } else if (child.type === "JSXExpressionContainer") {
      if (!isEmptyExpression(child)) return false;
    } else if (child.type === "JSXElement" || child.type === "JSXFragment") {
      if (!isDecorativeJsxChild(child)) return false;
    }
  }
  return true;
}

export function findDelegraTranslationEdits(source, filePath) {
  if (!shouldTransformDelegraFile(filePath)) return { code: source, changed: false, messages: [] };
  const parsed = parseSync(filePath, source, { lang: "tsx", sourceType: "module" });
  if (parsed.errors?.length) return { code: source, changed: false, messages: [] };
  return analyzeDelegraParsedSource(source, parsed);
}

function analyzeDelegraParsedSource(source, parsed) {
  const edits = [];
  const messages = [];

  function addEdit(start, end, replacement, text, kind) {
    if (kind === "text" && !text.includes("\n") && text !== text.trim()) return;
    const message = kind === "text" ? normalizeJsxText(text) : text;
    if (!isDisplayCopy(message)) return;
    edits.push({ start, end, replacement: replacement(message) });
    messages.push({ source: message, kind });
  }

  function visit(node, suppressText = false) {
    if (!node || typeof node !== "object") return;

    if (node.type === "JSXElement") {
      const name = elementName(node.openingElement?.name);
      if (SKIP_ELEMENTS.has(name)) return;

      for (const attribute of node.openingElement?.attributes ?? []) {
        if (attribute.type !== "JSXAttribute" || attribute.name?.type !== "JSXIdentifier") continue;
        if (!SAFE_ATTRIBUTES.has(attribute.name.name)) continue;
        const value = attribute.value;
        if (value?.type === "Literal" && typeof value.value === "string") {
          addEdit(
            value.start,
            value.end,
            (text) => `{__delegraT(${JSON.stringify(text)})}`,
            decodeJsxEntities(value.value),
            "attribute",
          );
        } else if (
          value?.type === "JSXExpressionContainer"
          && value.expression?.type === "Literal"
          && typeof value.expression.value === "string"
        ) {
          addEdit(
            value.expression.start,
            value.expression.end,
            (text) => `__delegraT(${JSON.stringify(text)})`,
            value.expression.value,
            "attribute",
          );
        }
      }

      // Render props and other JSX-valued attributes are part of the rendered
      // tree too (e.g. `trailing={<>...</>}` or `controls={items.map(...)}`).
      // Walk their expressions so standalone text inside them is localized.
      for (const attribute of node.openingElement?.attributes ?? []) {
        if (attribute.type !== "JSXAttribute") continue;
        if (attribute.value?.type === "JSXExpressionContainer") {
          visit(attribute.value.expression, false);
        }
      }

      const children = node.children ?? [];
      const meaningful = children.filter((child) => {
        if (child.type === "JSXText") return normalizeJsxText(child.value).length > 0;
        return !isEmptyExpression(child);
      });
      const hasText = meaningful.some((child) => child.type === "JSXText");
      const hasNonText = meaningful.some((child) => child.type !== "JSXText");
      const mixedContent = hasText && hasNonText;
      const decorativeOnly = hasNonText
        && meaningful.filter((child) => child.type !== "JSXText").every(isDecorativeJsxChild);

      if (!suppressText && (!mixedContent || decorativeOnly)) {
        for (const child of children) {
          if (child.type !== "JSXText") continue;
          addEdit(
            child.start,
            child.end,
            (text) => `{__delegraT(${JSON.stringify(text)})}`,
            child.value,
            "text",
          );
        }
      }

      for (const child of children) {
        if (child.type === "JSXText") continue;
        if (child.type === "JSXElement" || child.type === "JSXFragment") {
          const childName = child.type === "JSXElement" ? elementName(child.openingElement?.name) : "";
          visit(child, suppressText || (mixedContent && !decorativeOnly && INLINE_ELEMENTS.has(childName)));
        } else {
          visit(child, false);
        }
      }
      return;
    }

    if (node.type === "JSXFragment") {
      for (const child of node.children ?? []) {
        if (child.type === "JSXText") continue;
        visit(child, suppressText);
      }
      return;
    }

    for (const [key, value] of Object.entries(node)) {
      if (["start", "end", "type", "parent"].includes(key)) continue;
      if (Array.isArray(value)) {
        for (const item of value) visit(item, suppressText);
      } else if (value && typeof value === "object") {
        visit(value, suppressText);
      }
    }
  }

  visit(parsed.program);
  if (edits.length === 0) return { code: source, changed: false, messages: [] };

  const uniqueEdits = [...new Map(edits.map((edit) => [`${edit.start}:${edit.end}`, edit])).values()]
    .sort((left, right) => right.start - left.start);
  let output = source;
  for (const edit of uniqueEdits) {
    output = `${output.slice(0, edit.start)}${edit.replacement}${output.slice(edit.end)}`;
  }

  const importLine = 'import { delegraT as __delegraT } from "@/i18n/delegra";';
  let insertionPoint = 0;
  const body = parsed.program.body ?? [];
  for (const statement of body) {
    if (
      statement.type === "ExpressionStatement"
      && statement.expression?.type === "Literal"
      && typeof statement.expression.value === "string"
    ) {
      insertionPoint = statement.end;
      continue;
    }
    break;
  }
  output = `${output.slice(0, insertionPoint)}\n${importLine}\n${output.slice(insertionPoint)}`;

  return {
    code: output,
    changed: true,
    messages: messages.sort((left, right) => left.source.localeCompare(right.source)),
  };
}

export function transformDelegraSource(source, filePath) {
  const result = findDelegraTranslationEdits(source, filePath);
  return result.changed ? { code: result.code, map: null } : null;
}

function walkSourceFiles(directory, output = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(entryPath, output);
    } else if (/\.(?:ts|tsx)$/.test(entry.name)) {
      output.push(entryPath);
    }
  }
  return output;
}

export function scanDelegraUiSources(rootDirectory) {
  const uiSource = path.join(rootDirectory, "ui", "src");
  const files = walkSourceFiles(uiSource).filter(shouldScanDelegraManualFile).sort();
  const messages = new Map();
  const manualSources = new Set();
  for (const filePath of files) {
    const source = fs.readFileSync(filePath, "utf8");
    const isTsx = filePath.endsWith(".tsx");
    const parsed = parseSync(filePath, source, { lang: isTsx ? "tsx" : "ts", sourceType: "module" });
    if (parsed.errors?.length) continue;
    collectManualMessageSources(parsed.program, manualSources);
    collectDisplayPropertySources(parsed.program, manualSources);
    collectEmptyStateActionSources(parsed.program, manualSources);
    if (!shouldTransformDelegraFile(filePath)) continue;
    const result = analyzeDelegraParsedSource(source, parsed);
    for (const message of result.messages) {
      const existing = messages.get(message.source);
      if (existing) {
        existing.count += 1;
      } else {
        messages.set(message.source, {
          source: message.source,
          kind: message.kind,
          file: path.relative(rootDirectory, filePath).replaceAll("\\", "/"),
          count: 1,
        });
      }
    }
  }
  return { files: files.length, messages, manualSources };
}

function collectStringLiterals(node, output) {
  if (!node || typeof node !== "object") return;
  if ((node.type === "Literal" || node.type === "StringLiteral") && typeof node.value === "string") {
    output.add(node.value);
  }
  for (const [key, value] of Object.entries(node)) {
    if (["start", "end", "type", "parent"].includes(key)) continue;
    if (Array.isArray(value)) {
      for (const item of value) collectStringLiterals(item, output);
    } else if (value && typeof value === "object") {
      collectStringLiterals(value, output);
    }
  }
}

function collectManualMessageSources(node, output) {
  if (!node || typeof node !== "object") return;
  if (
    node.type === "CallExpression"
    && node.callee?.type === "Identifier"
    && node.callee.name === "delegraT"
  ) {
    collectStringLiterals(node.arguments?.[0], output);
  }
  for (const [key, value] of Object.entries(node)) {
    if (["start", "end", "type", "parent"].includes(key)) continue;
    if (Array.isArray(value)) {
      for (const item of value) collectManualMessageSources(item, output);
    } else if (value && typeof value === "object") {
      collectManualMessageSources(value, output);
    }
  }
}

function collectStaticMessageValues(node, output) {
  if (!node || typeof node !== "object") return;
  if ((node.type === "Literal" || node.type === "StringLiteral") && typeof node.value === "string") {
    output.add(node.value);
    return;
  }
  if (node.type === "TemplateLiteral" && (node.expressions?.length ?? 0) === 0) {
    const cooked = (node.quasis ?? []).map((quasi) => quasi.value?.cooked ?? "").join("");
    if (cooked) output.add(cooked);
    return;
  }
  if (node.type === "ConditionalExpression") {
    collectStaticMessageValues(node.consequent, output);
    collectStaticMessageValues(node.alternate, output);
    return;
  }
  if (node.type === "LogicalExpression") {
    collectStaticMessageValues(node.left, output);
    collectStaticMessageValues(node.right, output);
    return;
  }
  if (
    node.type === "ParenthesizedExpression"
    || node.type === "TSAsExpression"
    || node.type === "TSNonNullExpression"
    || node.type === "TSSatisfiesExpression"
  ) {
    collectStaticMessageValues(node.expression, output);
  }
}

function collectDisplayPropertySources(node, output) {
  if (!node || typeof node !== "object") return;
  if (node.type === "Property") {
    const keyName = node.key?.type === "Identifier"
      ? node.key.name
      : node.key?.type === "Literal"
        ? node.key.value
        : null;
    if (typeof keyName === "string" && DISPLAY_PROPERTY_KEYS.has(keyName)) {
      collectStaticMessageValues(node.value, output);
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (["start", "end", "type", "parent"].includes(key)) continue;
    if (Array.isArray(value)) {
      for (const item of value) collectDisplayPropertySources(item, output);
    } else if (value && typeof value === "object") {
      collectDisplayPropertySources(value, output);
    }
  }
}

// EmptyState translates its `action` prop at render time, so those CTA labels
// are valid catalog sources even though `action` is not a generic safe JSX
// attribute (it is also used for URLs and callbacks elsewhere).
function collectEmptyStateActionSources(node, output) {
  if (!node || typeof node !== "object") return;
  if (node.type === "JSXElement") {
    const name = elementName(node.openingElement?.name);
    if (name === "EmptyState") {
      for (const attribute of node.openingElement?.attributes ?? []) {
        if (attribute.type !== "JSXAttribute" || attribute.name?.type !== "JSXIdentifier") continue;
        if (attribute.name.name !== "action") continue;
        if (attribute.value?.type === "JSXExpressionContainer") {
          collectStaticMessageValues(attribute.value.expression, output);
        } else {
          collectStaticMessageValues(attribute.value, output);
        }
      }
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (["start", "end", "type", "parent"].includes(key)) continue;
    if (Array.isArray(value)) {
      for (const item of value) collectEmptyStateActionSources(item, output);
    } else if (value && typeof value === "object") {
      collectEmptyStateActionSources(value, output);
    }
  }
}

export function scanDelegraTranslatableMessages(rootDirectory) {
  const { files, messages } = scanDelegraUiSources(rootDirectory);
  return { files, messages };
}

export function scanDelegraManualMessageSources(rootDirectory) {
  return scanDelegraUiSources(rootDirectory).manualSources;
}

export function resolveDelegraDefaultLocale(mode, env = process.env) {
  const configuredLocale = env.DELEGRA_DEFAULT_LOCALE;
  if (configuredLocale) {
    if (configuredLocale !== "en" && configuredLocale !== "zh-CN") {
      throw new Error("DELEGRA_DEFAULT_LOCALE must be either en or zh-CN");
    }
    return configuredLocale;
  }
  if (env.NODE_ENV === "test" || mode !== "production") return "en";
  return "zh-CN";
}

export function delegraI18nPlugin(options = {}) {
  const defaultLocale = options.defaultLocale === "zh-CN" ? "zh-CN" : "en";
  return {
    name: "delegra-ui-i18n",
    enforce: "pre",
    transform(code, id) {
      return transformDelegraSource(code, id);
    },
    transformIndexHtml(html) {
      if (/<html\b[^>]*\blang=["'][^"']*["']/.test(html)) {
        return html.replace(
          /<html\b([^>]*\blang=)["'][^"']*["']/,
          `<html$1"${defaultLocale}"`,
        );
      }
      return html.replace(/<html\b/i, `<html lang="${defaultLocale}"`);
    },
  };
}
