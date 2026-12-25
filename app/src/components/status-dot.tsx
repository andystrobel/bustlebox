import type { ProjectActivity } from "@server/protocol.ts";
import { cn } from "@/lib/utils";

const ORDER: ProjectActivity[] = ["error", "waiting_approval", "working", "starting", "queued", "offline", "idle"];

/** The most urgent activity of several projects (for the agent dot). */
export function dominantActivity(activities: ProjectActivity[]): ProjectActivity {
  for (const a of ORDER) if (activities.includes(a)) return a;
  return "idle";
}

export function StatusDot({ activity, className }: { activity: ProjectActivity; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-block size-2 shrink-0 rounded-full",
        activity === "idle" && "bg-emerald-500",
        (activity === "working" || activity === "starting") && "animate-pulse bg-amber-500",
        activity === "waiting_approval" && "bg-sky-500 ring-2 ring-sky-500/30",
        (activity === "queued" || activity === "offline") && "bg-muted-foreground/50",
        activity === "error" && "bg-destructive",
        className,
      )}
    />
  );
}
