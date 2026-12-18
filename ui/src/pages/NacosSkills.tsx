import { useEffect, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CompanySkillListItem } from "@paperclipai/shared";
import { api, ApiError } from "../api/client";
import { queryKeys } from "../lib/queryKeys";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { DiscoveryCard } from "./CompanySkills";

type Entry = { key: string; name: string; description: string; latest: string; versions: string[] };
type Preview = { markdown: string; paths: string[]; sha256: string; version: string };

export function NacosPreview({ entry, installed, companyId, namespaceId, close, label }: {
  close: () => void; label: string;
  namespaceId: string;
  entry: Entry; installed?: CompanySkillListItem; companyId: string;
}) {
  const path = endpoint(companyId);
  const client = useQueryClient();
  const [expectedVersionId] = useState(installed?.currentVersionId ?? null);
  const [version, select] = useState(entry.latest);
  const preview = useQuery({
    queryKey: ["nacos-preview", companyId, namespaceId, entry.key, version],
    queryFn: () => api.post<Preview>(path + "/preview", { namespaceId, name: entry.name, version }),
    retry: false, gcTime: 0, refetchOnWindowFocus: false,
  });
  const install = useMutation({
    mutationFn: () => api.post(path + "/install", {
      namespaceId, name: entry.name, version, sha256: preview.data?.sha256,
      expectedVersionId,
    }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: queryKeys.companySkills.list(companyId) });
      if (installed) {
        await client.invalidateQueries({ queryKey: queryKeys.companySkills.versions(companyId, installed.id) });
        await client.invalidateQueries({ queryKey: queryKeys.companySkills.detail(companyId, installed.id) });
      }
      close();
    },
  });
  return <Dialog open onOpenChange={open => { if (!open && !install.isPending) close(); }}>
    <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-2xl" showCloseButton={!install.isPending}>
      <DialogHeader>
        <DialogTitle className="break-all pr-6">{entry.name}</DialogTitle>
        <DialogDescription>Nacos · {label}{installed ? " · Installed " + installed.sourceRef : ""}</DialogDescription>
      </DialogHeader>
      <div className="flex items-center justify-between gap-2 text-sm">
        <span className="font-medium">SKILL.md</span>
        <select aria-label="Version" className="max-w-48 rounded-md border bg-background px-2 py-1.5"
          value={version} disabled={install.isPending} onChange={e => { select(e.target.value); install.reset(); }}>
          {entry.versions.map(v => <option key={v} value={v}>{v}{v === entry.latest ? " · latest" : ""}</option>)}
        </select>
      </div>
      {preview.isFetching ? <p role="status">Loading preview…</p> : preview.data && <>
        <pre className="max-h-[42dvh] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/50 p-4 text-sm leading-relaxed">{preview.data.markdown}</pre>
        {preview.data.paths.length > 1 && <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">{preview.data.paths.length} files</summary>
          <pre className="mt-2 overflow-auto">{preview.data.paths.join("\n")}</pre>
        </details>}
      </>}
      {installed && <p className="text-sm text-muted-foreground">Replacing the company default overwrites local edits. Pinned agents keep their versions.</p>}
      {(preview.error || install.error) && <p role="alert" className="text-sm text-destructive">
        {(preview.error ?? install.error)?.message}
        <Button size="sm" variant="link" onClick={() => { install.reset(); void preview.refetch(); }}>Reload preview</Button>
      </p>}
      <DialogFooter>
        <Button variant="outline" disabled={install.isPending} onClick={close}>Cancel</Button>
        <Button disabled={!preview.data || preview.isFetching || !!preview.error || install.isPending}
          onClick={() => install.mutate()}>{install.isPending ? "Installing…" : installed ? "Replace with " + version : "Install skill"}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

const endpoint = (id: string) => "/companies/" + encodeURIComponent(id) + "/nacos-skills";

export function useNacosDiscovery(companyId: string, enabled: boolean, search: string) {
  const [query, setQuery] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim().slice(0, 128)), 300);
    return () => window.clearTimeout(timer);
  }, [search]);
  const storageKey = "nacos.namespace." + companyId;
  const [choice, choose] = useState<{ key: string; id: string }>();
  let selected = choice?.key === storageKey ? choice.id : null;
  if (!selected) {
    try { selected = localStorage.getItem(storageKey); } catch { /* Storage disabled. */ }
  }
  const path = endpoint(companyId);
  const spaces = useQuery({
    queryKey: ["nacos-namespaces", companyId],
    queryFn: () => api.get<{ configured: boolean; items?: { id: string; name: string }[]; defaultId?: string }>(
      path + "/namespaces"),
    enabled, retry: false, staleTime: 60000,
  });
  const options = spaces.data?.items ?? [];
  const active = options.find(item => item.id === selected) ?? options.find(item => item.id === spaces.data?.defaultId) ?? options[0];
  const namespaceId = active?.id ?? "";
  const list = useInfiniteQuery({
    queryKey: ["nacos-skills", companyId, namespaceId, query],
    queryFn: ({ pageParam }) => api.get<{ items?: Entry[]; more?: boolean }>(
      path + "?" + new URLSearchParams({ namespaceId, q: query, page: String(pageParam) })),
    initialPageParam: 1,
    getNextPageParam: (page, pages) => page.more ? pages.length + 1 : undefined,
    enabled: enabled && !!namespaceId, retry: false, staleTime: 60000,
  });
  const denied = spaces.error instanceof ApiError && spaces.error.status === 403;
  const available = enabled && !denied && !!(spaces.data?.configured || spaces.error);
  const control = active && <select aria-label="Namespace" title="Nacos namespace"
    className="h-10 max-w-52 truncate rounded-md border border-input bg-background px-3 text-sm shadow-sm"
    value={namespaceId} onChange={e => {
      const id = e.target.value;
      choose({ key: storageKey, id });
      try { localStorage.setItem(storageKey, id); } catch { /* Storage disabled. */ }
    }}>
    {options.map(item => <option key={item.id} value={item.id}>
      {item.name}{options.some(other => other.id !== item.id && other.name === item.name) ? " · " + item.id : ""}
    </option>)}
  </select>;
  const refresh = () => {
    void spaces.refetch();
    if (active) void list.refetch();
  };
  const status = !available ? null : spaces.error || list.error ?
    <span role="alert">Nacos unavailable <Button variant="link" onClick={refresh}>Retry</Button></span>
    : !active ? "No accessible namespaces" : list.isFetching ? "Loading Nacos skills…"
    : list.hasNextPage ? <Button variant="outline" size="sm" onClick={() => void list.fetchNextPage()}>Load more from Nacos</Button> : null;
  return { available, control, status, refresh, loading: list.isFetching || spaces.isFetching,
    namespaceId, label: active?.name ?? "", pages: available ? list.data?.pages : undefined };
}

export function mergeNacosCards(cards: DiscoveryCard[], pages: ReturnType<typeof useNacosDiscovery>["pages"], label: string) {
  const merged = new Map(cards.map(card => [card.key, card]));
  for (const page of pages ?? []) for (const entry of page.items ?? []) {
    const current = merged.get(entry.key);
    merged.set(entry.key, {
      key: entry.key, skillId: null, catalogRef: null, slug: entry.name, name: entry.name,
      tagline: null, description: entry.description, categories: [], color: null, iconUrl: null,
      agentCount: 0, starCount: 0, forkCount: 0, installed: false, required: false, forkedFrom: false, updatedAt: 0,
      ...current, author: "Nacos · " + label, version: entry.latest, sourceLabel: "Nacos", nacos: entry,
    });
  }
  return Array.from(merged.values());
}
