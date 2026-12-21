export interface DelegraCatalogValidation {
  catalog: unknown;
  scan: { files: number; messages: Map<string, unknown> };
  errors: string[];
  translated: number;
  total: number;
  coverage: number;
  untranslated: string[];
}

export function validateDelegraCatalog(repositoryRoot?: string): DelegraCatalogValidation;
