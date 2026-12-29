import type { Agent } from "@paperclipai/shared";
import { EXPERT_DISCLOSURE_LABELS, resolveEmployeeExpertCard } from "@/lib/agent-expert-profile";

export function ExpertProfileReadout({ agent }: {
  agent: Pick<Agent, "capabilities" | "title" | "metadata">;
}) {
  const card = resolveEmployeeExpertCard(agent);
  const restricted = card.disclosureState === "restricted";
  const introduction = card.introduction;
  return (
    <div className="flex flex-col gap-2 px-(--agent-detail-module-inset) py-1.5 text-sm">
      <div>
        <div className="text-xs text-muted-foreground">Expert introduction</div>
        {introduction && introduction.length > 0 ? (
          <p className="whitespace-pre-wrap break-words text-sm text-foreground">{introduction}</p>
        ) : introduction === "" ? (
          <p className="text-xs text-muted-foreground">Empty string</p>
        ) : (
          <p className="text-xs text-muted-foreground">Not set</p>
        )}
      </div>
      <div>
        <div className="text-xs text-muted-foreground">Capability tags</div>
        {card.tags.length > 0 ? (
          <div className="mt-1 flex flex-wrap gap-1.5">
            {card.tags.map((tag, index) => (
              <span
                key={`${tag}-${index}`}
                className="rounded-md border border-border bg-muted px-2 py-0.5 text-xs text-foreground"
              >
                {tag || "Empty"}
              </span>
            ))}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">None</p>
        )}
      </div>
      <div className="text-xs">
        <span className="text-muted-foreground">Visible to employees: </span>
        <span
          className={
            restricted
              ? "text-destructive"
              : card.disclosureState === "available"
                ? "text-foreground"
                : "text-amber-600 dark:text-amber-400"
          }
        >
          {EXPERT_DISCLOSURE_LABELS[card.disclosureState]}
        </span>
      </div>
    </div>
  );
}
