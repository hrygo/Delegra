import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { validateDelegraCatalog } from "../../../.delegra/i18n/check.mjs";

const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url));

describe("Delegra zh-CN catalog", () => {
  it("contains only valid, currently used display messages", () => {
    const result = validateDelegraCatalog(repositoryRoot);

    expect(result.errors).toEqual([]);
    expect(result.translated).toBeGreaterThan(0);
    expect(result.total).toBeGreaterThan(result.translated);
    expect(path.isAbsolute(repositoryRoot)).toBe(true);
  }, 15_000);
});
