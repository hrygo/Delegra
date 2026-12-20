import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { scanDelegraUiSources } from "./vite-plugin.mjs";

const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const MAX_STRING_LENGTH = 2_000;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function placeholders(value) {
  return Array.from(value.matchAll(/{{\s*([A-Za-z0-9_.-]+)\s*}}/g), (match) => match[1]).sort();
}

function urlsIn(value) {
  return Array.from(value.matchAll(/\bhttps?:\/\/[^\s<>"')]+/gi), (match) => match[0]).sort();
}

function validateTranslation(source, translation, location, errors) {
  if (typeof translation !== "string" || !translation.trim()) {
    errors.push(`${location}: translation must be a non-empty string`);
    return;
  }
  if (placeholders(source).join("\u0000") !== placeholders(translation).join("\u0000")) {
    errors.push(`${location}: interpolation placeholders must match the English source`);
  }
  const relativeLimit = Math.max(source.length * 4 + 64, source.length + 128);
  if (translation.length > Math.min(MAX_STRING_LENGTH, relativeLimit)) {
    errors.push(`${location}: translation is too long`);
  }
  if (/<\/?[A-Za-z][A-Za-z0-9:-]*(?:\s[^>]*)?>/.test(translation)) {
    errors.push(`${location}: raw HTML is not allowed`);
  }
  if (/\son[A-Za-z]+\s*=/i.test(translation)) {
    errors.push(`${location}: event-handler attributes are not allowed`);
  }
  if (/\b(?:javascript|data)\s*:/i.test(translation)) {
    errors.push(`${location}: executable or embedded-data URLs are not allowed`);
  }
  const sourceUrls = new Set(urlsIn(source));
  if (urlsIn(translation).some((url) => !sourceUrls.has(url))) {
    errors.push(`${location}: translation must not add URLs`);
  }
}

function validateMessageMap(messages, candidates, literalSources, prefix, errors) {
  if (!isPlainObject(messages)) {
    errors.push(`${prefix} must be an object`);
    return 0;
  }
  let count = 0;
  for (const [source, translation] of Object.entries(messages)) {
    count += 1;
    if (!candidates.has(source) && !literalSources.has(source)) {
      errors.push(`${prefix}.${source}: source text is not present in the current UI`);
    }
    validateTranslation(source, translation, `${prefix}.${source}`, errors);
  }
  return count;
}

export function validateDelegraCatalog(repositoryRoot = path.resolve(currentDirectory, "../..")) {
  const catalogPath = path.join(currentDirectory, "locales", "zh-CN.json");
  const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  const scan = scanDelegraUiSources(repositoryRoot);
  const manualSources = scan.manualSources;
  const errors = [];

  if (!isPlainObject(catalog)) {
    errors.push("catalog root must be an object");
  } else {
    if (catalog.locale !== "zh-CN") errors.push('catalog.locale must be "zh-CN"');
    validateMessageMap(catalog.messages, scan.messages, manualSources, "messages", errors);
    if (catalog.contexts !== undefined) {
      if (!isPlainObject(catalog.contexts)) {
        errors.push("contexts must be an object");
      } else {
        for (const [context, messages] of Object.entries(catalog.contexts)) {
          validateMessageMap(messages, scan.messages, manualSources, `contexts.${context}`, errors);
        }
      }
    }
  }

  const translated = isPlainObject(catalog?.messages) ? Object.keys(catalog.messages).length : 0;
  const total = scan.messages.size;
  const coverage = total === 0 ? 100 : Math.round((translated / total) * 1000) / 10;
  const untranslated = [...scan.messages.keys()]
    .filter((source) => !(source in (catalog.messages ?? {})))
    .sort();

  return { catalog, scan, errors, translated, total, coverage, untranslated };
}

function runCli() {
  const result = validateDelegraCatalog();
  if (result.errors.length > 0) {
    console.error(
      `Delegra i18n validation failed (${result.errors.length} error${result.errors.length === 1 ? "" : "s"}):`,
    );
    for (const error of result.errors.slice(0, 100)) console.error(`- ${error}`);
    if (result.errors.length > 100) console.error(`- ... and ${result.errors.length - 100} more`);
    process.exitCode = 1;
    return;
  }

  console.log(
    `Delegra zh-CN catalog valid: ${result.translated} translated / ${result.total} transformable UI messages (${result.coverage}% coverage); ${result.untranslated.length} fall back to English across ${result.scan.files} UI files.`,
  );

  if (process.argv.includes("--details")) {
    console.log("\nUntranslated messages:");
    for (const source of result.untranslated) console.log(`- ${source}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
