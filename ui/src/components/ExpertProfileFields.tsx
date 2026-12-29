import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  EXPERT_CAPABILITY_TAGS_MAX,
  EXPERT_CAPABILITY_TAG_MAX_LENGTH,
  EXPERT_CAPABILITY_TAG_SEPARATOR_PATTERN,
  EXPERT_INTRODUCTION_MAX_LENGTH,
  parseCapabilityTagDraft,
} from "@/lib/agent-expert-profile";

const inputClass =
  "w-full rounded-md border border-border px-2.5 py-1.5 bg-transparent outline-none text-sm font-mono placeholder:text-muted-foreground/40";

function isComposingEvent(event: React.SyntheticEvent): boolean {
  const synthetic = event as React.SyntheticEvent & { isComposing?: boolean };
  const native = event.nativeEvent as { isComposing?: boolean; keyCode?: number } | undefined;
  return Boolean(native?.isComposing || synthetic.isComposing || native?.keyCode === 229);
}

export function ExpertIntroductionEditor({ value, onCommit }: {
  value: string;
  onCommit: (value: string | null) => void;
}) {
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setDraft(value);
    setError(null);
  }, [value]);
  const overLimit = draft.length > EXPERT_INTRODUCTION_MAX_LENGTH;
  return (
    <div className="space-y-1">
      <textarea
        aria-label="Expert introduction"
        rows={3}
        className={cn(inputClass, "resize-y font-sans")}
        value={draft}
        placeholder="Describe what this expert can help employees with"
        onChange={(event) => {
          const next = event.target.value;
          if (next.length > EXPERT_INTRODUCTION_MAX_LENGTH && next.length > draft.length) {
            setError(`最多 ${EXPERT_INTRODUCTION_MAX_LENGTH} 个字符，请精简后再输入`);
            return;
          }
          setDraft(next);
          setError(null);
          onCommit(next.trim() ? next : null);
        }}
        onBlur={() => {
          onCommit(draft.trim() ? draft : null);
          if (!draft.trim()) setDraft("");
        }}
      />
      <div className="flex items-start justify-between gap-3 text-xs text-muted-foreground">
        <span className={error ? "text-destructive" : undefined}>
          {error ?? (overLimit
            ? `已有内容超过 ${EXPERT_INTRODUCTION_MAX_LENGTH} 字，可继续精简；保存前请确认`
            : "员工端 DSH 专家广场显示的介绍，优先于 Title；为空时回退显示 Title。")}
        </span>
        <span className={cn("shrink-0 tabular-nums", overLimit && "text-destructive")}>
          {draft.length}/{EXPERT_INTRODUCTION_MAX_LENGTH}
        </span>
      </div>
    </div>
  );
}

export function CapabilityTagsEditor({
  tags,
  draft,
  error,
  onTagsChange,
  onDraftChange,
  onErrorChange,
}: {
  tags: string[];
  draft: string;
  error: string | null;
  onTagsChange: (tags: string[]) => void;
  onDraftChange: (draft: string) => void;
  onErrorChange: (error: string | null) => void;
}) {
  function commitRaw(raw: string): boolean {
    const result = parseCapabilityTagDraft(tags, raw);
    if (!result.ok) {
      onErrorChange(result.error);
      return false;
    }
    if (result.tags.length !== tags.length) onTagsChange(result.tags);
    onErrorChange(null);
    onDraftChange("");
    return true;
  }

  function handleInput(next: string) {
    if (EXPERT_CAPABILITY_TAG_SEPARATOR_PATTERN.test(next)) {
      const parts = next.split(EXPERT_CAPABILITY_TAG_SEPARATOR_PATTERN);
      const rest = parts.pop() ?? "";
      const completed = parts.join(",");
      const result = parseCapabilityTagDraft(tags, completed);
      if (!result.ok) {
        onErrorChange(result.error);
        onDraftChange(next);
        return;
      }
      if (result.tags.length !== tags.length) onTagsChange(result.tags);
      onErrorChange(null);
      onDraftChange(rest);
      return;
    }
    onDraftChange(next);
    onErrorChange(null);
  }

  return (
    <div className="space-y-2">
      {tags.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {tags.map((tag, index) => (
            <span
              key={`${tag}-${index}`}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-2 py-0.5 text-xs text-foreground"
            >
              {tag || <span className="text-muted-foreground">（空标签）</span>}
              <button
                type="button"
                aria-label={`Remove tag ${tag}`}
                className="rounded-sm text-muted-foreground hover:text-foreground"
                onClick={() => {
                  onTagsChange(tags.filter((_, tagIndex) => tagIndex !== index));
                  onErrorChange(null);
                }}
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      )}
      <input
        aria-label="Capability tags"
        className={inputClass}
        value={draft}
        placeholder="输入标签后按回车、逗号或换行添加"
        onChange={(event) => {
          const next = event.target.value;
          if (isComposingEvent(event)) {
            onDraftChange(next);
            return;
          }
          handleInput(next);
        }}
        onCompositionEnd={(event) => {
          handleInput(event.currentTarget.value);
        }}
        onPaste={(event) => {
          const pasted = event.clipboardData?.getData("text") ?? "";
          if (!pasted || !EXPERT_CAPABILITY_TAG_SEPARATOR_PATTERN.test(pasted)) return;
          event.preventDefault();
          handleInput(`${draft}${pasted}`);
        }}
        onKeyDown={(event) => {
          if (isComposingEvent(event)) return;
          if (event.key === "Enter" || event.key === "," || event.key === "，") {
            event.preventDefault();
            if (!draft.trim()) {
              onDraftChange("");
              onErrorChange(null);
              return;
            }
            commitRaw(draft);
          } else if (event.key === "Backspace" && draft.length === 0 && tags.length > 0) {
            onTagsChange(tags.slice(0, -1));
            onErrorChange(null);
          }
        }}
        onBlur={() => {
          if (!draft.trim()) {
            onDraftChange("");
            onErrorChange(null);
            return;
          }
          commitRaw(draft);
        }}
      />
      <p className={cn("text-xs", error ? "text-destructive" : "text-muted-foreground")}>
        {error ?? `员工端 DSH 专家广场显示的短标签；支持回车、逗号、中文逗号或换行分隔，不填时整段介绍会作为唯一标签显示（最多 ${EXPERT_CAPABILITY_TAGS_MAX} 个，每个不超过 ${EXPERT_CAPABILITY_TAG_MAX_LENGTH} 字）。`}
      </p>
    </div>
  );
}
