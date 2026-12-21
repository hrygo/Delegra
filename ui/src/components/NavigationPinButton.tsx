import { Pin, PinOff } from "lucide-react";
import { cn } from "@/lib/utils";
import { delegraT } from "@/i18n/delegra";
import type { usePinnedNavigation } from "@/hooks/usePinnedNavigation";

export type PinControls = Pick<ReturnType<typeof usePinnedNavigation>, "keys" | "canPin" | "toggle">;

interface NavigationPinButtonProps {
  pinKey: string;
  label: string;
  pins: PinControls;
  className: string;
}

export function NavigationPinButton({ pinKey, label, pins, className }: NavigationPinButtonProps) {
  const pinned = pins.keys.has(pinKey);
  const Icon = pinned ? PinOff : Pin;
  const action = pinned
    ? delegraT("Unpin {{label}}", { values: { label } })
    : delegraT("Pin {{label}}", { values: { label } });
  const actionTitle = pinned
    ? delegraT("Unpin {{label}} from sidebar", { values: { label } })
    : delegraT("Pin {{label}} to sidebar", { values: { label } });

  return (
    <button
      type="button"
      aria-label={action}
      title={actionTitle}
      aria-pressed={pinned}
      disabled={!pins.canPin}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        pins.toggle(pinKey);
      }}
      className={cn(
        "flex items-center justify-center rounded-md outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
        pinned ? "text-foreground" : "text-muted-foreground",
        className,
      )}
    >
      <Icon aria-hidden className="size-3.5" />
    </button>
  );
}
