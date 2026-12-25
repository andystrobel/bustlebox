import { useState } from "react";
import { useTranslation } from "react-i18next";
import { IconCheck as CheckIcon, IconPencil as PencilIcon, IconPlayerPlay as PlayIcon, IconRepeat as RepeatIcon, IconPlayerSkipForward as SkipForwardIcon } from "@tabler/icons-react";
import { toast } from "sonner";
import type { RoutinePart } from "@server/protocol.ts";
import { describeSchedule, formatWhen } from "@server/schedule-text.ts";
import { Button } from "@/components/ui/button";
import { ApiError, api } from "@/lib/api";
import { editRoutine, useStore } from "@/lib/store";
import { useLang } from "@/components/routines-view";
import { cn } from "@/lib/utils";

const TZ = "Europe/Berlin";

/** Routine parts in the chat (concept 3.14): run marker, "created/changed" card, "missed runs" question. */
export function RoutineCard({ part, messageId }: { part: RoutinePart; messageId: string }) {
  const { t } = useTranslation();
  const lang = useLang();
  const routine = useStore((s) => s.routines.find((r) => r.id === part.routineId));
  const agentName = useStore((s) => s.agents.find((a) => a.id === routine?.agentId)?.name ?? "");
  const [busy, setBusy] = useState(false);
  const fail = (error: unknown) => toast.error(t("errors.generic", { error: (error as Error).message }));

  if (part.event === "run") {
    return (
      <button
        type="button"
        disabled={!routine}
        onClick={() => routine && editRoutine(routine.agentId, { id: routine.id })}
        title={routine ? t("routines.edit") : undefined}
        className="inline-flex items-center gap-1.5 justify-self-start rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground disabled:hover:text-muted-foreground"
      >
        <RepeatIcon className="size-3" />
        {t("routines.card_run", { name: routine?.name ?? part.name })}
      </button>
    );
  }

  if (part.event === "missed") {
    const decided = part.decision && part.decision !== "pending" ? part.decision : null;
    const decide = async (decision: "run" | "skip") => {
      setBusy(true);
      try {
        await api.decideMissed(messageId, decision);
      } catch (error) {
        const reason = error instanceof ApiError ? error.message : "";
        if (reason === "busy") toast.info(t("routines.busy"));
        else if (reason === "offline") toast.error(t("routines.offline", { name: agentName }));
        else fail(error);
      } finally {
        setBusy(false);
      }
    };
    if (decided) {
      return (
        <p className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          {decided === "run" ? <CheckIcon className="size-3.5" /> : <SkipForwardIcon className="size-3.5" />}
          {t(`routines.missedDone_${decided}`)}
        </p>
      );
    }
    if (!routine) return null;
    return (
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy} onClick={() => void decide("run")}>
          <PlayIcon />
          {t("routines.missedRun")}
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void decide("skip")}>
          {t("routines.missedSkip")}
        </Button>
      </div>
    );
  }

  // created / updated
  if (!routine) {
    return <p className="text-xs text-muted-foreground italic">{t("routines.card_deleted")}</p>;
  }
  const off = !routine.enabled;
  return (
    <div className={cn("grid max-w-md gap-2 rounded-lg border p-3 text-sm", off && part.heldBack ? "border-amber-500/40 bg-amber-500/5" : "bg-muted/30")}>
      <div className="flex items-center gap-2">
        <RepeatIcon className="size-4 text-muted-foreground" />
        <span className="font-medium">{t(part.event === "created" ? "routines.card_created" : "routines.card_updated")}</span>
      </div>
      <div className="grid gap-0.5">
        <p className="font-medium">{routine.name}</p>
        <p className="text-xs text-muted-foreground">
          {describeSchedule(routine.schedule, lang)}
          {" · "}
          {off ? t("routines.off") : routine.nextRunAt ? t("routines.next", { when: formatWhen(routine.nextRunAt, TZ, lang) }) : t("routines.noNext")}
          {" · "}
          {t(`routines.notify_${routine.notify}`)}
        </p>
      </div>
      {off && part.heldBack && <p className="text-xs text-amber-800 dark:text-amber-300">{t("routines.heldBack")}</p>}
      <div className="flex gap-2">
        <Button size="sm" variant="outline" onClick={() => editRoutine(routine.agentId, { id: routine.id })}>
          <PencilIcon />
          {t("routines.edit")}
        </Button>
        <Button size="sm" variant={off ? "default" : "outline"} onClick={() => void api.updateRoutine(routine.id, { enabled: off }).catch(fail)}>
          {off ? t("routines.turnOn") : t("routines.turnOff")}
        </Button>
      </div>
    </div>
  );
}
