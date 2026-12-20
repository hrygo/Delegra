import zhCN from "./locales/zh-CN.json";

export type DelegraLocale = "en" | "zh-CN";

export interface DelegraTranslationCatalog {
  locale: "zh-CN";
  messages: Record<string, string>;
  contexts?: Record<string, Record<string, string>>;
}

export interface DelegraTranslateOptions {
  context?: string;
  values?: Record<string, string | number>;
}

declare const __DELEGRA_DEFAULT_LOCALE__: string | undefined;

export const DELEGRA_LOCALE_STORAGE_KEY = "delegra.locale";
export const DELEGRA_SUPPORTED_LOCALES: readonly DelegraLocale[] = ["en", "zh-CN"];

const catalog = zhCN as DelegraTranslationCatalog;

export function isDelegraLocale(value: unknown): value is DelegraLocale {
  return value === "en" || value === "zh-CN";
}

export function resolveDelegraDefaultLocale(): DelegraLocale {
  if (typeof __DELEGRA_DEFAULT_LOCALE__ !== "undefined" && isDelegraLocale(__DELEGRA_DEFAULT_LOCALE__)) {
    return __DELEGRA_DEFAULT_LOCALE__;
  }
  return "en";
}

function storedLocale(): DelegraLocale | null {
  if (typeof window === "undefined") return null;
  try {
    const value = window.localStorage.getItem(DELEGRA_LOCALE_STORAGE_KEY);
    return isDelegraLocale(value) ? value : null;
  } catch {
    return null;
  }
}

export function resolveDelegraInitialLocale(): DelegraLocale {
  return storedLocale() ?? resolveDelegraDefaultLocale();
}

let currentLocale: DelegraLocale = resolveDelegraInitialLocale();

function applyDocumentLocale(locale: DelegraLocale) {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = locale;
  }
}

applyDocumentLocale(currentLocale);

export function getDelegraLocale(): DelegraLocale {
  return currentLocale;
}

/** Intl locale used by display-only date and time formatters. */
export function getDelegraIntlLocale(): "en-US" | "zh-CN" {
  return currentLocale === "zh-CN" ? "zh-CN" : "en-US";
}

export function setDelegraLocale(
  locale: DelegraLocale,
  options: { reload?: boolean } = {},
): void {
  currentLocale = locale;
  applyDocumentLocale(locale);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(DELEGRA_LOCALE_STORAGE_KEY, locale);
    } catch {
      // The in-memory switch still applies when storage is unavailable.
    }
  }
  if (options.reload !== false && typeof window !== "undefined" && window.location) {
    window.location.reload();
  }
}

function interpolate(template: string, values?: Record<string, string | number>): string {
  if (!values) return template;
  return template.replace(/{{\s*([A-Za-z0-9_.-]+)\s*}}/g, (match, key: string) => {
    const value = values[key];
    return value === undefined ? match : String(value);
  });
}

export function translateDelegraMessage(
  source: string,
  locale: DelegraLocale,
  translationCatalog: DelegraTranslationCatalog = catalog,
  options: DelegraTranslateOptions = {},
): string {
  if (locale === "en") return interpolate(source, options.values);
  const contextual = options.context
    ? translationCatalog.contexts?.[options.context]?.[source]
    : undefined;
  const translated = contextual ?? translationCatalog.messages[source];
  return interpolate(translated ?? source, options.values);
}

export function delegraT(source: string, options: DelegraTranslateOptions = {}): string {
  return translateDelegraMessage(source, currentLocale, catalog, options);
}
