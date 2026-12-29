import { describe, expect, it } from "vitest";
import {
  applyCapabilityTags,
  applyDisclosureVisible,
  parseCapabilityTagDraft,
  readCapabilityTags,
  readExpertDisclosure,
  resolveEmployeeExpertCard,
} from "./agent-expert-profile";

describe("agent expert profile mapping", () => {
  it("mirrors valid raw disclosure states and keeps introduction/tags per server mapping", () => {
    const card = resolveEmployeeExpertCard({
      title: "Engineer",
      capabilities: "Builds reliable platforms",
      metadata: { capabilityTags: ["k8s", "go"], toolScope: ["read_file"] },
    });
    expect(card).toMatchObject({
      disclosureState: "available",
      introduction: "Builds reliable platforms",
      introductionSource: "capabilities",
      tags: ["k8s", "go"],
      tagFallback: false,
      toolScope: ["read_file"],
    });

    for (const state of ["available", "missing", "stale", "restricted"] as const) {
      expect(resolveEmployeeExpertCard({
        title: "Engineer",
        capabilities: "Builds reliable platforms",
        metadata: { disclosureState: state, capabilityTags: ["k8s"], toolScope: ["read_file"] },
      }).disclosureState).toBe(state);
    }
  });

  it("uses capabilities truthiness only when raw disclosureState is absent or invalid", () => {
    expect(resolveEmployeeExpertCard({
      title: "Platform Expert",
      capabilities: "Builds things",
      metadata: { disclosureState: "bogus" },
    }).disclosureState).toBe("available");
    expect(resolveEmployeeExpertCard({
      title: "Platform Expert",
      capabilities: " ",
      metadata: { disclosureState: "bogus" },
    }).disclosureState).toBe("available");
    expect(resolveEmployeeExpertCard({
      title: "Platform Expert",
      capabilities: "",
      metadata: null,
    }).disclosureState).toBe("missing");
    expect(resolveEmployeeExpertCard({
      title: "Platform Expert",
      capabilities: null,
      metadata: null,
    }).disclosureState).toBe("missing");
    expect(readExpertDisclosure({ disclosureState: "missing" }, "Builds things")).toBe("missing");
    expect(readExpertDisclosure({ disclosureState: "stale" }, "Builds things")).toBe("stale");
    expect(readExpertDisclosure({ disclosureState: "restricted" }, "Builds things")).toBe("restricted");
    expect(readExpertDisclosure({}, "Builds things")).toBe("available");
    expect(readExpertDisclosure({}, "")).toBe("missing");
    expect(readExpertDisclosure(null)).toBe("missing");
  });

  it("uses nullish introduction semantics without trimming, treating empty string as a value", () => {
    expect(resolveEmployeeExpertCard({
      title: "Platform Expert",
      capabilities: "",
      metadata: {},
    })).toMatchObject({
      disclosureState: "missing",
      introduction: "",
      introductionSource: "capabilities",
    });
    expect(resolveEmployeeExpertCard({
      title: "Platform Expert",
      capabilities: "   ",
      metadata: {},
    })).toMatchObject({
      disclosureState: "available",
      introduction: "   ",
      introductionSource: "capabilities",
    });
    expect(resolveEmployeeExpertCard({
      title: "  Platform Expert  ",
      capabilities: null,
      metadata: null,
    })).toMatchObject({
      introduction: "  Platform Expert  ",
      introductionSource: "title",
    });
    expect(resolveEmployeeExpertCard({
      title: "",
      capabilities: null,
      metadata: null,
    })).toMatchObject({
      introduction: "",
      introductionSource: "title",
    });
    expect(resolveEmployeeExpertCard({
      title: null,
      capabilities: null,
      metadata: null,
    })).toMatchObject({
      introduction: null,
      introductionSource: null,
      tags: [],
      tagFallback: false,
      toolScope: [],
    });
  });

  it("keeps capabilityTags arrays verbatim and only falls back when the value is not an array", () => {
    expect(resolveEmployeeExpertCard({
      title: "Platform Expert",
      capabilities: "Builds things",
      metadata: { capabilityTags: [] },
    }).tags).toEqual([]);
    expect(resolveEmployeeExpertCard({
      title: "Platform Expert",
      capabilities: "Builds things",
      metadata: { capabilityTags: ["k8s", "", "   ", 3, null, " go "] },
    }).tags).toEqual(["k8s", "", "   ", " go "]);
    expect(resolveEmployeeExpertCard({
      title: "Platform Expert",
      capabilities: "Builds things",
      metadata: {},
    })).toMatchObject({
      tags: ["Builds things"],
      tagFallback: true,
    });
    expect(resolveEmployeeExpertCard({
      title: "Platform Expert",
      capabilities: "",
      metadata: { capabilityTags: "k8s" },
    })).toMatchObject({
      tags: [],
      tagFallback: false,
    });
  });

  it("filters toolScope strings and hides fields when restricted", () => {
    expect(resolveEmployeeExpertCard({
      title: "Engineer",
      capabilities: "Builds things",
      metadata: { toolScope: ["read_file", "", 3, " write_file "] },
    }).toolScope).toEqual(["read_file", "", " write_file "]);
    expect(resolveEmployeeExpertCard({
      title: "Engineer",
      capabilities: "Builds things",
      metadata: { toolScope: "read_file" },
    }).toolScope).toEqual([]);

    expect(resolveEmployeeExpertCard({
      title: "Engineer",
      capabilities: "Builds things",
      metadata: {
        disclosureState: "restricted",
        capabilityTags: ["k8s"],
        toolScope: ["read_file"],
      },
    })).toMatchObject({
      disclosureState: "restricted",
      introduction: null,
      introductionSource: null,
      tags: [],
      tagFallback: false,
      toolScope: [],
    });
  });

  it("merges metadata updates without dropping unrelated keys", () => {
    const base = { owner: "team-a", toolScope: ["read_file"], capabilityTags: ["old"] };
    expect(applyCapabilityTags(base, [" k8s ", "k8s", "go"])).toEqual({
      owner: "team-a",
      toolScope: ["read_file"],
      capabilityTags: ["k8s", "go"],
    });
    expect(applyCapabilityTags(base, [])).toEqual({
      owner: "team-a",
      toolScope: ["read_file"],
    });
    expect(applyDisclosureVisible(base, false)).toEqual({
      owner: "team-a",
      toolScope: ["read_file"],
      capabilityTags: ["old"],
      disclosureState: "restricted",
    });
    expect(applyDisclosureVisible({ ...base, disclosureState: "restricted" }, true).disclosureState).toBe("available");
    expect(applyDisclosureVisible(base, true)).not.toHaveProperty("disclosureState");
  });

  it("reads capability tags as string elements verbatim", () => {
    expect(readCapabilityTags(["k8s", "", 3, null, " go "])).toEqual(["k8s", "", " go "]);
    expect(readCapabilityTags("k8s")).toEqual([]);
    expect(readCapabilityTags(undefined)).toEqual([]);
  });

  it("validates tag drafts across comma, Chinese comma and newline separators", () => {
    expect(parseCapabilityTagDraft([], "k8s, go，ops\nui,")).toEqual({
      ok: true,
      tags: ["k8s", "go", "ops", "ui"],
    });
    expect(parseCapabilityTagDraft(["k8s"], "k8s, go")).toEqual({
      ok: true,
      tags: ["k8s", "go"],
    });
    const tooLong = "x".repeat(25);
    expect(parseCapabilityTagDraft([], `k8s,${tooLong}`)).toEqual({
      ok: false,
      error: "每个标签最多 24 个字符",
    });
    const eight = ["a", "b", "c", "d", "e", "f", "g", "h"];
    expect(parseCapabilityTagDraft(eight, "i")).toEqual({
      ok: false,
      error: "最多添加 8 个标签",
    });
    expect(parseCapabilityTagDraft(eight, "a")).toEqual({ ok: true, tags: eight });
  });
});
