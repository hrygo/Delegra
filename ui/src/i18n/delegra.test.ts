// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";

import {
  DELEGRA_LOCALE_STORAGE_KEY,
  delegraT,
  getDelegraIntlLocale,
  getDelegraLocale,
  setDelegraLocale,
  translateDelegraMessage,
  type DelegraTranslationCatalog,
} from "./delegra";

const catalog: DelegraTranslationCatalog = {
  locale: "zh-CN",
  messages: {
    "Create task": "创建任务",
    "Assigned to {{name}}": "已分配给 {{name}}",
  },
  contexts: {
    agent: {
      Open: "开启",
    },
  },
};

describe("Delegra display localization", () => {
  beforeEach(() => {
    window.localStorage.clear();
    setDelegraLocale("en", { reload: false });
  });

  it("returns the English source for the English locale and unknown messages", () => {
    expect(translateDelegraMessage("Create task", "en", catalog)).toBe("Create task");
    expect(
      translateDelegraMessage("Assigned to {{name}}", "en", catalog, { values: { name: "Codex" } }),
    ).toBe("Assigned to Codex");
    expect(translateDelegraMessage("Missing message", "zh-CN", catalog)).toBe("Missing message");
  });

  it("translates source-keyed messages with context and interpolation", () => {
    expect(translateDelegraMessage("Create task", "zh-CN", catalog)).toBe("创建任务");
    expect(translateDelegraMessage("Open", "zh-CN", catalog)).toBe("Open");
    expect(translateDelegraMessage("Open", "zh-CN", catalog, { context: "agent" })).toBe("开启");
    expect(
      translateDelegraMessage("Assigned to {{name}}", "zh-CN", catalog, { values: { name: "Codex" } }),
    ).toBe("已分配给 Codex");
  });

  it("switches the Intl formatting locale with the display locale", () => {
    expect(getDelegraIntlLocale()).toBe("en-US");
    setDelegraLocale("zh-CN", { reload: false });
    expect(getDelegraIntlLocale()).toBe("zh-CN");
  });

  it("applies the shipped zh-CN catalog to display copy and leaves unknown strings untouched", () => {
    setDelegraLocale("zh-CN", { reload: false });
    expect(delegraT("Inbox")).toBe("收件箱");
    expect(delegraT("{{count}}m ago", { values: { count: 5 } })).toBe("5 分钟前");
    expect(delegraT("Not in the catalog")).toBe("Not in the catalog");
  });

  it("persists a display-only locale and updates the document language", () => {
    setDelegraLocale("zh-CN", { reload: false });

    expect(getDelegraLocale()).toBe("zh-CN");
    expect(window.localStorage.getItem(DELEGRA_LOCALE_STORAGE_KEY)).toBe("zh-CN");
    expect(document.documentElement.lang).toBe("zh-CN");
  });
});
