import { ChevronRight } from "lucide-react";
import { cn } from "../../lib/cn";

/** Plain title of a section that has no fold control of its own. */
export function SectionTitle({ title }: { title: string }) {
  return (
    <div className="flex h-9 shrink-0 items-center px-2 text-[13px] font-medium">
      <span className="truncate">{title}</span>
    </div>
  );
}

/** Header of the collapsible run log; open, it takes the remaining height and scrolls on its own. */
export function SectionHeader({
  title,
  count,
  open,
  onToggle,
}: {
  title: string;
  count?: number;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      aria-expanded={open}
      className="flex h-9 w-full shrink-0 items-center gap-2 rounded-[9px] px-2 text-left text-[13px] font-medium outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/25"
      onClick={onToggle}
      type="button"
    >
      <span className="flex-1 truncate">{title}</span>
      {count !== undefined && (
        <span className="text-[12px] font-normal tabular-nums text-muted-foreground">{count}</span>
      )}
      <ChevronRight
        aria-hidden
        className={cn(
          "size-3.5 shrink-0 text-muted-foreground transition-transform",
          open && "rotate-90"
        )}
        strokeWidth={1.8}
      />
    </button>
  );
}

/** Wrapper that gives the open section the free height and keeps closed ones at header size. */
export const sectionClass = (open: boolean, extra?: string): string =>
  cn("flex min-w-0 flex-col", open ? "min-h-0 flex-1" : "shrink-0", extra);
