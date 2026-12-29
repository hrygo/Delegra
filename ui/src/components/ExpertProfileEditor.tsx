import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Agent } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { useToastActions } from "@/context/ToastContext";
import { queryKeys } from "@/lib/queryKeys";
import {
  applyCapabilityTags,
  applyDisclosureVisible,
  expertMetadataRecord,
  normalizeExpertMetadata,
  parseCapabilityTagDraft,
  readCapabilityTags,
  readExpertDisclosure,
} from "@/lib/agent-expert-profile";
import { AgentPanel } from "./agent-detail/AgentPanels";
import { ToggleField } from "./agent-config-primitives";
import { CapabilityTagsEditor, ExpertIntroductionEditor } from "./ExpertProfileFields";

function sameTags(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((tag, index) => tag === right[index]);
}

type ProfileSnapshot = {
  capabilities: string | null;
  tags: string[];
  visible: boolean;
};

function snapshotFromAgent(agent: Pick<Agent, "capabilities" | "metadata">): ProfileSnapshot {
  const metadata = expertMetadataRecord(agent.metadata);
  const capabilities = agent.capabilities ?? null;
  return {
    capabilities,
    tags: readCapabilityTags(metadata.capabilityTags),
    visible: readExpertDisclosure(metadata, capabilities) !== "restricted",
  };
}

export interface ExpertProfileDraft {
  capabilities: string | null;
  tags: string[];
  tagInput: string;
  tagError: string | null;
  visible: boolean;
  saving: boolean;
  error: string | null;
  dirty: boolean;
  setCapabilities: (value: string | null) => void;
  setTags: (tags: string[]) => void;
  setTagInput: (value: string) => void;
  setTagError: (error: string | null) => void;
  setVisible: (visible: boolean) => void;
  save: () => Promise<boolean>;
  discard: () => void;
}

export function useExpertProfileDraft({
  agent,
  companyId,
}: {
  agent: Agent;
  companyId?: string;
}): ExpertProfileDraft {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const initialSnapshot = useMemo(
    () => snapshotFromAgent(agent),
    // Snapshot tracks persisted identity fields only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agent.capabilities, agent.metadata],
  );
  const [baseline, setBaseline] = useState<ProfileSnapshot>(initialSnapshot);
  const [capabilities, setCapabilities] = useState<string | null>(initialSnapshot.capabilities);
  const [tags, setTags] = useState<string[]>(initialSnapshot.tags);
  const [tagInput, setTagInput] = useState("");
  const [tagError, setTagError] = useState<string | null>(null);
  const [visible, setVisible] = useState(initialSnapshot.visible);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const agentIdRef = useRef(agent.id);
  agentIdRef.current = agent.id;
  const dirtyRef = useRef(false);
  const previousAgentIdRef = useRef(agent.id);

  const committedDirty = capabilities !== baseline.capabilities
    || !sameTags(tags, baseline.tags)
    || visible !== baseline.visible;
  const dirty = committedDirty || tagInput.trim().length > 0;

  useLayoutEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  const applySnapshot = useCallback((snapshot: ProfileSnapshot) => {
    setBaseline(snapshot);
    setCapabilities(snapshot.capabilities);
    setTags(snapshot.tags);
    setVisible(snapshot.visible);
  }, []);

  // Keep local fields in sync with external refreshes of the same agent while
  // the user has no pending edits; never overwrite an active draft. Switching
  // agents always resets to the new agent's persisted profile below.
  useEffect(() => {
    if (previousAgentIdRef.current !== agent.id) return;
    if (dirtyRef.current) return;
    const next = snapshotFromAgent(agent);
    if (
      next.capabilities === baseline.capabilities
      && sameTags(next.tags, baseline.tags)
      && next.visible === baseline.visible
    ) {
      return;
    }
    applySnapshot(next);
    setTagInput("");
    setTagError(null);
    setError(null);
    // Only persisted agent fields should trigger an external refresh sync;
    // local baseline changes are handled explicitly by save/discard/reset.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.capabilities, agent.id, agent.metadata, applySnapshot]);

  useEffect(() => {
    if (previousAgentIdRef.current === agent.id) return;
    previousAgentIdRef.current = agent.id;
    applySnapshot(snapshotFromAgent(agent));
    setTagInput("");
    setTagError(null);
    setError(null);
    setSaving(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.id, applySnapshot]);

  const discard = useCallback(() => {
    applySnapshot(snapshotFromAgent(agent));
    setTagInput("");
    setTagError(null);
    setError(null);
  }, [agent, applySnapshot]);

  const save = useCallback(async (): Promise<boolean> => {
    if (saving) return false;
    const flushed = parseCapabilityTagDraft(tags, tagInput);
    if (!flushed.ok) {
      setTagError(flushed.error);
      return false;
    }
    const nextTags = flushed.tags;
    if (!sameTags(nextTags, tags)) setTags(nextTags);
    setTagInput("");
    setTagError(null);

    const capabilitiesDirty = capabilities !== baseline.capabilities;
    const tagsDirty = !sameTags(nextTags, baseline.tags);
    const visibleDirty = visible !== baseline.visible;
    if (!capabilitiesDirty && !tagsDirty && !visibleDirty) return true;

    const patch: Record<string, unknown> = {};
    if (capabilitiesDirty) {
      patch.capabilities = capabilities && capabilities.trim() ? capabilities : null;
    }
    if (tagsDirty || visibleDirty) {
      let nextMetadata = expertMetadataRecord(agent.metadata);
      if (tagsDirty) nextMetadata = applyCapabilityTags(nextMetadata, nextTags);
      if (visibleDirty) nextMetadata = applyDisclosureVisible(nextMetadata, visible);
      patch.metadata = normalizeExpertMetadata(nextMetadata);
    }

    const agentId = agent.id;
    const targetCompanyId = companyId ?? agent.companyId;
    setSaving(true);
    setError(null);
    try {
      const updated = await agentsApi.update(agentId, patch, targetCompanyId);
      const updatedSnapshot = snapshotFromAgent(updated);
      if (agentIdRef.current === agentId) {
        applySnapshot(updatedSnapshot);
        setTagInput("");
        setTagError(null);
        setError(null);
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agentId) }),
        agent.urlKey ? queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.urlKey) }) : Promise.resolve(),
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.configRevisions(agentId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(targetCompanyId) }),
      ]);
      pushToast({ title: "Agent saved", body: "Expert profile updated.", tone: "success" });
      return true;
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : "Could not save expert profile";
      if (agentIdRef.current === agentId) setError(message);
      pushToast({ title: "Save failed", body: message, tone: "error" });
      return false;
    } finally {
      if (agentIdRef.current === agentId) setSaving(false);
    }
  }, [agent, applySnapshot, baseline, capabilities, companyId, pushToast, queryClient, saving, tagInput, tags, visible]);

  return {
    capabilities,
    tags,
    tagInput,
    tagError,
    visible,
    saving,
    error,
    dirty,
    setCapabilities,
    setTags,
    setTagInput,
    setTagError,
    setVisible,
    save,
    discard,
  };
}

export function ExpertProfileEditor({ draft }: {
  draft: ExpertProfileDraft;
}) {
  return (
    <AgentPanel
      title="Expert profile"
      aria-label="Expert profile"
      className="min-h-(--agent-detail-tile-min-h)"
      meta={draft.dirty ? <span>Unsaved profile changes</span> : undefined}
    >
      <div className="flex flex-col gap-4 px-(--agent-detail-module-inset) pt-1 pb-(--agent-detail-module-inset)">
        <p className="text-xs text-muted-foreground">
          员工端 DSH 专家广场展示的专家资料。页面底部的 Save / Discard 会同时保存或放弃此区域与下方 AGENTS.md 的修改。
        </p>
        <div className="min-w-0 max-w-3xl space-y-4">
          <div>
            <div className="mb-1 text-xs text-muted-foreground">Expert introduction</div>
            <ExpertIntroductionEditor value={draft.capabilities ?? ""} onCommit={draft.setCapabilities} />
          </div>
          <div>
            <div className="mb-1 text-xs text-muted-foreground">Capability tags</div>
            <CapabilityTagsEditor
              tags={draft.tags}
              draft={draft.tagInput}
              error={draft.tagError}
              onTagsChange={draft.setTags}
              onDraftChange={draft.setTagInput}
              onErrorChange={draft.setTagError}
            />
          </div>
          <ToggleField
            label="Visible to employees"
            hint="关闭后员工端不显示专家介绍、能力标签与工具范围。"
            checked={draft.visible}
            onChange={draft.setVisible}
          />
        </div>
        {draft.error ? <p role="alert" className="text-sm text-destructive">{draft.error}</p> : null}
      </div>
    </AgentPanel>
  );
}
