export interface DelegraI18nPluginOptions {
  defaultLocale?: "en" | "zh-CN";
}

export interface DelegraI18nPlugin {
  name: string;
  enforce: "pre";
  transform: (code: string, id: string) => { code: string; map: null } | null;
  transformIndexHtml: (html: string) => string;
}

export function delegraI18nPlugin(options?: DelegraI18nPluginOptions): DelegraI18nPlugin;
export function transformDelegraSource(source: string, filePath: string): { code: string; map: null } | null;
export function findDelegraTranslationEdits(source: string, filePath: string): {
  code: string;
  changed: boolean;
  messages: Array<{ source: string; kind: "text" | "attribute" }>;
};
export function shouldTransformDelegraFile(filePath: string): boolean;
export function scanDelegraTranslatableMessages(rootDirectory: string): {
  files: number;
  messages: Map<string, { source: string; kind: "text" | "attribute"; file: string; count: number }>;
};
export function scanDelegraManualMessageSources(rootDirectory: string): Set<string>;
export function scanDelegraUiSources(rootDirectory: string): {
  files: number;
  messages: Map<string, { source: string; kind: "text" | "attribute"; file: string; count: number }>;
  manualSources: Set<string>;
};
export function resolveDelegraDefaultLocale(
  mode: string,
  env?: Record<string, string | undefined>,
): "en" | "zh-CN";
