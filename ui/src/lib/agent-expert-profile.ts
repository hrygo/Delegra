export const EXPERT_INTRODUCTION_MAX_LENGTH = 500;
export const EXPERT_CAPABILITY_TAGS_MAX = 8;
export const EXPERT_CAPABILITY_TAG_MAX_LENGTH = 24;
export const EXPERT_CAPABILITY_TAG_SEPARATOR_PATTERN = /[,，\n]/;

export type ExpertDisclosureState = "available" | "missing" | "stale" | "restricted";

const VALID_DISCLOSURE_STATES: readonly ExpertDisclosureState[] = [
  "available",
  "missing",
  "stale",
  "restricted",
];

export const EXPERT_DISCLOSURE_LABELS: Record<ExpertDisclosureState, string> = {
  available: "Available",
  missing: "Missing — employees see no expert introduction",
  stale: "Stale — employees see no expert introduction",
  restricted: "Restricted — not shown to employees",
};

type MetadataRecord = Record<string, unknown>;

export function expertMetadataRecord(value: unknown): MetadataRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? { ...(value as MetadataRecord) }
    : {};
}

export function normalizeExpertMetadata(value: MetadataRecord | null | undefined): MetadataRecord | null {
  if (!value || Object.keys(value).length === 0) return null;
  return value;
}

/**
 * Mirrors the server capability-tag projection: an array keeps every string
 * element verbatim (including empty or whitespace-only strings); any other
 * value is treated as unset.
 */
export function readCapabilityTags(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/**
 * Mirrors `mapAgentSummary` in server/src/services/employee-experts-store.ts:
 * a valid raw disclosureState wins; otherwise a truthy `capabilities` string
 * means available and everything else (including an empty string) means
 * missing.
 */
export function readExpertDisclosure(value: unknown, capabilities: string | null = null): ExpertDisclosureState {
  const raw = expertMetadataRecord(value).disclosureState;
  if (typeof raw === "string" && (VALID_DISCLOSURE_STATES as readonly string[]).includes(raw)) {
    return raw as ExpertDisclosureState;
  }
  return capabilities ? "available" : "missing";
}

/**
 * Mirrors the employee expert directory summary mapping in
 * server/src/services/employee-experts-store.ts#mapAgentSummary:
 * - valid raw disclosureState is preserved, otherwise capabilities truthiness
 *   decides available/missing;
 * - introduction is `capabilities ?? title ?? null` without trimming or
 *   treating an empty string as missing;
 * - capability tags come from metadata.capabilityTags when it is an array
 *   (string elements kept verbatim, including an empty array) and otherwise
 *   fall back to `[capabilities]` only when capabilities is truthy;
 * - restricted hides introduction, tags and toolScope.
 */
export function resolveEmployeeExpertCard(input: {
  title: string | null;
  capabilities: string | null;
  metadata: unknown;
}) {
  const metadata = expertMetadataRecord(input.metadata);
  const capabilities = input.capabilities ?? null;
  const title = input.title ?? null;
  const disclosureState = readExpertDisclosure(metadata, capabilities);
  const restricted = disclosureState === "restricted";
  const rawTags = metadata.capabilityTags;
  const capabilityList = Array.isArray(rawTags)
    ? rawTags.filter((item): item is string => typeof item === "string")
    : capabilities
      ? [capabilities]
      : [];
  const rawToolScope = metadata.toolScope;
  const toolScope = Array.isArray(rawToolScope)
    ? rawToolScope.filter((item): item is string => typeof item === "string")
    : [];
  const introduction = restricted ? null : (capabilities ?? title ?? null);
  const introductionSource: "capabilities" | "title" | null = restricted
    ? null
    : capabilities !== null
      ? "capabilities"
      : title !== null
        ? "title"
        : null;

  return {
    disclosureState,
    introduction,
    introductionSource,
    tags: restricted ? [] : capabilityList,
    tagFallback: !restricted && !Array.isArray(rawTags) && Boolean(capabilities),
    toolScope: restricted ? [] : toolScope,
  };
}

export type CapabilityTagDraftResult =
  | { ok: true; tags: string[] }
  | { ok: false; error: string };

/**
 * Validates and merges pending tag input. Input can contain ASCII commas,
 * Chinese commas or newlines; all validation runs before mutating, so an
 * invalid batch is kept intact by callers.
 */
export function parseCapabilityTagDraft(
  existing: readonly string[],
  raw: string,
): CapabilityTagDraftResult {
  const pieces = raw
    .split(EXPERT_CAPABILITY_TAG_SEPARATOR_PATTERN)
    .map((piece) => piece.trim())
    .filter(Boolean);
  if (pieces.length === 0) return { ok: true, tags: [...existing] };
  const next = [...existing];
  for (const piece of pieces) {
    if (piece.length > EXPERT_CAPABILITY_TAG_MAX_LENGTH) {
      return { ok: false, error: `每个标签最多 ${EXPERT_CAPABILITY_TAG_MAX_LENGTH} 个字符` };
    }
    if (next.includes(piece)) continue;
    if (next.length >= EXPERT_CAPABILITY_TAGS_MAX) {
      return { ok: false, error: `最多添加 ${EXPERT_CAPABILITY_TAGS_MAX} 个标签` };
    }
    next.push(piece);
  }
  return { ok: true, tags: next };
}

export function applyCapabilityTags(metadata: unknown, tags: readonly string[]): MetadataRecord {
  const next = expertMetadataRecord(metadata);
  const cleaned = [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))];
  if (cleaned.length > 0) next.capabilityTags = cleaned;
  else delete next.capabilityTags;
  return next;
}

export function applyDisclosureVisible(metadata: unknown, visible: boolean): MetadataRecord {
  const next = expertMetadataRecord(metadata);
  if (visible) {
    if (Object.prototype.hasOwnProperty.call(next, "disclosureState")) next.disclosureState = "available";
    else delete next.disclosureState;
  } else {
    next.disclosureState = "restricted";
  }
  return next;
}
