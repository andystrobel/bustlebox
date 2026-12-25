import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconAlertTriangle as AlertTriangleIcon, IconCheck as CheckIcon, IconChevronRight as ChevronRightIcon, IconCircleDashed as CircleDashedIcon, IconLoader as LoaderIcon, IconPencil as PencilIcon, IconPlayerPlay as PlayIcon, IconPlus as PlusIcon, IconRepeat as RepeatIcon, IconPlayerSkipForward as SkipForwardIcon, IconTrash as Trash2Icon, IconX as XIcon } from "@tabler/icons-react";
import { toast } from "sonner";
import type { TFunction } from "i18next";
import type { Agent, Routine, RoutineNotify, RoutineRun, RoutineRunStatus } from "@server/protocol.ts";
import { buildSchedule, describeSchedule, formatWhen, parseSchedule, type ScheduleKind, type ScheduleModel } from "@server/schedule-text.ts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { SettingsField } from "@/components/settings-field";
import { SimpleSelect } from "@/components/simple-select";
import { MarkdownText, ProjectChip } from "@/components/chat/message-parts";
import { ApiError, api } from "@/lib/api";
import { closeRoutineEditor, editRoutine, loadRoutineRuns, openProject, useStore } from "@/lib/store";
import { runtimeOf, projectTitle } from "@/lib/format";
import { cn } from "@/lib/utils";

const TZ = "Europe/Berlin";

export function useLang(): "de" | "en" {
  const { i18n } = useTranslation();
  return i18n.language.startsWith("en") ? "en" : "de";
}

/** Runs a routine now and says what happens (shared by list and chat cards). */
export async function runRoutineNow(routine: Routine, agentName: string, t: TFunction): Promise<void> {
  try {
    await api.runRoutine(routine.id);
    toast.success(t(routine.notify === "always" ? "routines.started" : "routines.startedQuiet", { name: routine.name }));
  } catch (error) {
    const reason = error instanceof ApiError ? error.message : "";
    if (reason === "busy") toast.info(t("routines.busy"));
    else if (reason === "offline") toast.error(t("routines.offline", { name: agentName }));
    else toast.error(t("errors.generic", { error: (error as Error).message }));
  }
}

export function RoutinesView({ agent }: { agent: Agent }) {
  const { t } = useTranslation();
  // Select the stable array, filter outside: a new array per render would loop.
  const all = useStore((s) => s.routines);
  const routines = useMemo(() => all.filter((r) => r.agentId === agent.id), [all, agent.id]);
  const editor = useStore((s) => s.routineEditor);
  const editing = editor && (editor.id === "new" || routines.some((r) => r.id === editor.id)) ? editor : null;

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto grid max-w-3xl grid-cols-[minmax(0,1fr)] gap-6 px-6 py-6 max-md:px-4">
        <div className="flex items-start gap-3">
          <RepeatIcon className="mt-0.5 size-5 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-medium">{t("routines.title", { name: agent.name })}</h3>
            <p className="text-xs leading-relaxed text-muted-foreground">{t("routines.intro", { name: agent.name })}</p>
          </div>
          <Button size="sm" variant="outline" className="shrink-0 max-md:size-8 max-md:px-0" aria-label={t("routines.add")} onClick={() => editRoutine(agent.id, { id: "new" })}>
            <PlusIcon />
            <span className="max-md:hidden">{t("routines.add")}</span>
          </Button>
        </div>

        {routines.length === 0 ? (
          <div className="grid gap-1 rounded-lg border border-dashed px-4 py-6 text-center">
            <p className="text-sm text-muted-foreground">{t("routines.empty", { name: agent.name })}</p>
            <p className="text-xs text-muted-foreground/80">{t("routines.emptyHint")}</p>
          </div>
        ) : (
          <ul className="grid grid-cols-[minmax(0,1fr)] gap-2">
            {routines.map((r) => (
              <RoutineRow key={r.id} routine={r} agent={agent} />
            ))}
          </ul>
        )}
      </div>
      <RoutineEditor
        agent={agent}
        open={!!editing}
        routine={editing && editing.id !== "new" ? routines.find((r) => r.id === editing.id) : undefined}
        projectId={editing?.projectId}
      />
    </div>
  );
}

const STATUS_ICON: Record<RoutineRunStatus, React.ReactNode> = {
  running: <LoaderIcon className="size-3.5 animate-spin text-sky-600" />,
  done: <CheckIcon className="size-3.5 text-emerald-600" />,
  attention: <AlertTriangleIcon className="size-3.5 text-amber-600" />,
  failed: <XIcon className="size-3.5 text-destructive" />,
  skipped: <SkipForwardIcon className="size-3.5 text-muted-foreground" />,
  missed: <CircleDashedIcon className="size-3.5 text-muted-foreground" />,
};

function RoutineRow({ routine, agent }: { routine: Routine; agent: Agent }) {
  const { t } = useTranslation();
  const lang = useLang();
  const creator = useStore((s) => (routine.createdBy !== "user" ? s.agents.find((a) => a.id === routine.createdBy) : undefined));
  const [confirmDelete, setConfirmDelete] = useState(false);
  const running = routine.lastStatus === "running";
  const fail = (error: unknown) => toast.error(t("errors.generic", { error: (error as Error).message }));

  return (
    <li className="group/routine rounded-lg border px-3 py-2.5">
      <div className="flex items-start gap-3">
        <Switch
          className="mt-0.5"
          checked={routine.enabled}
          aria-label={t("routines.enabled")}
          onCheckedChange={(enabled) => void api.updateRoutine(routine.id, { enabled }).catch(fail)}
        />
        <div className="grid min-w-0 flex-1 gap-0.5">
          <p className="flex min-w-0 items-center gap-2 text-sm font-medium">
            <span className="truncate">{routine.name}</span>
            {creator && <span className="shrink-0 text-xs font-normal text-muted-foreground">{t("routines.byAgent", { name: creator.name })}</span>}
          </p>
          <p className="text-xs text-muted-foreground">
            {describeSchedule(routine.schedule, lang)}
            {" · "}
            {!routine.enabled
              ? t("routines.off")
              : routine.nextRunAt
                ? t("routines.next", { when: formatWhen(routine.nextRunAt, TZ, lang) })
                : t("routines.noNext")}
            {" · "}
            {t(`routines.notify_${routine.notify}`)}
          </p>
          <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            <ProjectChip link={`bustlebox://project/${routine.projectId}`} />
            {routine.lastStatus && (
              <span className="inline-flex items-center gap-1">
                {STATUS_ICON[routine.lastStatus]}
                {t(`routines.status_${routine.lastStatus}`)}
                {routine.lastRunAt && !running && <> · {t("routines.last", { when: formatWhen(routine.lastRunAt, TZ, lang) })}</>}
              </span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 gap-0.5">
          <Button
            variant="ghost"
            size="icon-xs"
            title={t("routines.runNow")}
            disabled={running}
            onClick={() => void runRoutineNow(routine, agent.name, t)}
          >
            {running ? <LoaderIcon className="animate-spin" /> : <PlayIcon />}
          </Button>
          <Button variant="ghost" size="icon-xs" title={t("routines.edit")} onClick={() => editRoutine(agent.id, { id: routine.id })}>
            <PencilIcon />
          </Button>
          <Button variant="ghost" size="icon-xs" title={t("routines.delete")} onClick={() => setConfirmDelete(true)}>
            <Trash2Icon />
          </Button>
        </div>
      </div>
      <RunHistory routine={routine} />
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("routines.deleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("routines.deleteBody", { name: routine.name })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("routines.cancel")}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void api.deleteRoutine(routine.id).catch(fail)}>
              {t("routines.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
}

function RunHistory({ routine }: { routine: Routine }) {
  const { t } = useTranslation();
  const lang = useLang();
  const [open, setOpen] = useState(false);
  const runs = useStore((s) => s.routineRuns[routine.id]);
  useEffect(() => {
    if (open) void loadRoutineRuns(routine.id).catch(() => undefined);
  }, [open, routine.id]);

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="mt-1 pl-12">
      <CollapsibleTrigger className="group/hist flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
        <ChevronRightIcon className="size-3.5 transition-transform group-data-[panel-open]/hist:rotate-90" />
        {t("routines.history")}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="mt-2 grid gap-2">
          {runs && runs.length === 0 && <li className="text-xs text-muted-foreground">{t("routines.historyEmpty")}</li>}
          {runs?.map((run) => (
            <RunEntry key={run.id} run={run} routine={routine} lang={lang} />
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

function RunEntry({ run, routine, lang }: { run: RoutineRun; routine: Routine; lang: "de" | "en" }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const text = run.output ?? "";
  const long = text.length > 280;
  return (
    <li className="grid gap-1 rounded-md bg-muted/40 px-2.5 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="inline-flex items-center gap-1 font-medium">
          {STATUS_ICON[run.status]}
          {t(`routines.status_${run.status}`)}
        </span>
        <span className="text-muted-foreground">
          {formatWhen(run.scheduledFor ?? run.startedAt, TZ, lang)} · {t(`routines.trigger_${run.trigger}`)}
          {run.reason && <> · {t(`routines.reason_${run.reason}`)}</>}
        </span>
        {run.messageId && (
          <button
            type="button"
            className="ml-auto text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            onClick={() => openProject(routine.projectId, run.messageId)}
          >
            {t("routines.showInProject")}
          </button>
        )}
      </div>
      {text && (
        <div className={cn("text-sm", !expanded && long && "line-clamp-4")}>
          <MarkdownText text={expanded || !long ? text : text.slice(0, 600)} />
        </div>
      )}
      {long && (
        <button type="button" className="justify-self-start text-muted-foreground hover:text-foreground" onClick={() => setExpanded(!expanded)}>
          {expanded ? "−" : "…"}
        </button>
      )}
      {run.error && !text && <p className="text-destructive">{run.error}</p>}
    </li>
  );
}

// ---------------------------------------------------------------- editor

type Draft = {
  name: string;
  prompt: string;
  projectId: string;
  schedule: ScheduleModel;
  notify: RoutineNotify;
  model: string | null;
  maxMinutes: string;
  enabled: boolean;
};

function today(): string {
  const d = new Date(Date.now() + 24 * 3600_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function draftFor(routine: Routine | undefined, projectId: string): Draft {
  if (routine) {
    return {
      name: routine.name,
      prompt: routine.prompt,
      projectId: routine.projectId,
      schedule: parseSchedule(routine.schedule),
      notify: routine.notify,
      model: routine.model,
      maxMinutes: String(routine.maxMinutes),
      enabled: routine.enabled,
    };
  }
  return {
    name: "",
    prompt: "",
    projectId,
    schedule: { kind: "weekly", time: "08:00", days: [1], dayOfMonth: 1, date: today(), cron: "0 8 * * 1" },
    notify: "always",
    model: null,
    maxMinutes: "30",
    enabled: true,
  };
}

function RoutineEditor({ agent, open, routine, projectId }: { agent: Agent; open: boolean; routine?: Routine; projectId?: string }) {
  const { t } = useTranslation();
  const lang = useLang();
  const allProjects = useStore((s) => s.projects);
  const projects = useMemo(() => allProjects.filter((tp) => tp.agentId === agent.id && tp.status === "active"), [allProjects, agent.id]);
  const selectedProject = useStore((s) => s.selection.projectId);
  const server = useStore((s) => s.server);
  const general = projects.find((tp) => tp.kind === "general");
  const fallbackProject = projectId ?? (projects.some((tp) => tp.id === selectedProject) ? selectedProject! : (general?.id ?? ""));
  const [draft, setDraft] = useState<Draft>(() => draftFor(routine, fallbackProject));
  const [preview, setPreview] = useState<{ next: number[]; text: string } | { error: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // A fresh draft whenever the editor opens for something else.
  useEffect(() => {
    if (open) setDraft(draftFor(routine, fallbackProject));
  }, [open, routine?.id, projectId]);

  const schedule = useMemo(() => buildSchedule(draft.schedule), [draft.schedule]);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      api
        .previewSchedule(schedule, lang)
        .then((p) => !cancelled && setPreview(p))
        .catch((error) => !cancelled && setPreview({ error: (error as Error).message }));
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [schedule, open, lang]);

  const patch = (p: Partial<Draft>) => setDraft((d) => ({ ...d, ...p }));
  const patchSchedule = (p: Partial<ScheduleModel>) => setDraft((d) => ({ ...d, schedule: { ...d.schedule, ...p } }));
  const runtime = runtimeOf(agent, server);
  const minutes = Number(draft.maxMinutes);
  const valid =
    draft.name.trim().length > 0 &&
    draft.prompt.trim().length > 0 &&
    !!draft.projectId &&
    !!preview &&
    !("error" in preview) &&
    Number.isInteger(minutes) &&
    minutes >= 1 &&
    minutes <= 240;

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    setBusy(true);
    const input = {
      projectId: draft.projectId,
      name: draft.name.trim(),
      prompt: draft.prompt.trim(),
      schedule,
      notify: draft.notify,
      model: draft.model,
      maxMinutes: minutes,
      enabled: draft.enabled,
    };
    try {
      if (routine) await api.updateRoutine(routine.id, input);
      else await api.createRoutine(agent.id, input);
      toast.success(t("routines.saved"));
      closeRoutineEditor();
    } catch (error) {
      toast.error(t("errors.generic", { error: (error as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  const days = t("routines.weekdaysShort").split(",");
  const weekOrder = [1, 2, 3, 4, 5, 6, 0];
  const kinds: ScheduleKind[] = ["once", "daily", "weekly", "monthly", "cron"];

  return (
    <Dialog open={open} onOpenChange={(o) => !o && closeRoutineEditor()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <form onSubmit={save} className="grid gap-5">
          <DialogHeader>
            <DialogTitle>{routine ? t("routines.editTitle") : t("routines.newTitle")}</DialogTitle>
            <DialogDescription>{t("routines.editorIntro", { name: agent.name })}</DialogDescription>
          </DialogHeader>

          <SettingsField id="routine-name" label={t("routines.name")} hint={t("routines.nameHint")}>
            <Input
              id="routine-name"
              autoFocus
              maxLength={80}
              placeholder={t("routines.namePlaceholder")}
              value={draft.name}
              onChange={(e) => patch({ name: e.target.value })}
            />
          </SettingsField>

          <SettingsField id="routine-prompt" label={t("routines.prompt")} hint={t("routines.promptHint", { name: agent.name })}>
            <Textarea
              id="routine-prompt"
              rows={5}
              className="max-h-64 field-sizing-fixed"
              placeholder={t("routines.promptPlaceholder")}
              value={draft.prompt}
              onChange={(e) => patch({ prompt: e.target.value })}
            />
          </SettingsField>

          <SettingsField id="routine-project" label={t("routines.project")} hint={t("routines.projectHint")}>
            <SimpleSelect
              id="routine-project"
              value={draft.projectId || null}
              onChange={(v) => v && patch({ projectId: v })}
              options={projects.map((tp) => ({ value: tp.id, label: projectTitle(tp, t) }))}
            />
          </SettingsField>

          <div className="grid gap-3 rounded-lg border p-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <SettingsField id="routine-freq" label={t("routines.frequency")}>
                <SimpleSelect
                  id="routine-freq"
                  value={draft.schedule.kind}
                  onChange={(v) => {
                    if (!v) return;
                    const kind = v as ScheduleKind;
                    // Switching to "custom" starts from the current schedule.
                    patchSchedule(kind === "cron" ? { kind, cron: cronStart(schedule) } : { kind, date: draft.schedule.date || today() });
                  }}
                  options={kinds.map((k) => ({ value: k, label: t(`routines.freq_${k}`) }))}
                />
              </SettingsField>
              {draft.schedule.kind !== "cron" && (
                <SettingsField id="routine-time" label={t("routines.time")}>
                  <Input id="routine-time" type="time" value={draft.schedule.time} onChange={(e) => patchSchedule({ time: e.target.value })} />
                </SettingsField>
              )}
            </div>

            {draft.schedule.kind === "once" && (
              <SettingsField id="routine-date" label={t("routines.date")}>
                <Input id="routine-date" type="date" value={draft.schedule.date} onChange={(e) => patchSchedule({ date: e.target.value })} />
              </SettingsField>
            )}
            {draft.schedule.kind === "weekly" && (
              <SettingsField label={t("routines.days")}>
                <div className="flex flex-wrap gap-1" role="group" aria-label={t("routines.days")}>
                  {weekOrder.map((d) => {
                    const on = draft.schedule.days.includes(d);
                    return (
                      <Button
                        key={d}
                        type="button"
                        size="sm"
                        variant={on ? "default" : "outline"}
                        aria-pressed={on}
                        className="w-11"
                        onClick={() => {
                          const next = on ? draft.schedule.days.filter((x) => x !== d) : [...draft.schedule.days, d];
                          // At least one day stays selected.
                          if (next.length > 0) patchSchedule({ days: next.sort((a, b) => a - b) });
                        }}
                      >
                        {days[d]}
                      </Button>
                    );
                  })}
                </div>
              </SettingsField>
            )}
            {draft.schedule.kind === "monthly" && (
              <SettingsField id="routine-dom" label={t("routines.dayOfMonth")} hint={draft.schedule.dayOfMonth > 28 ? t("routines.dayOfMonthHint") : undefined}>
                <SimpleSelect
                  id="routine-dom"
                  className="w-32"
                  value={String(draft.schedule.dayOfMonth)}
                  onChange={(v) => v && patchSchedule({ dayOfMonth: Number(v) })}
                  options={Array.from({ length: 31 }, (_, i) => ({ value: String(i + 1), label: `${i + 1}.` }))}
                />
              </SettingsField>
            )}
            {draft.schedule.kind === "cron" && (
              <SettingsField id="routine-cron" label={t("routines.cron")} hint={t("routines.cronHint")}>
                <Input
                  id="routine-cron"
                  className="font-mono"
                  value={draft.schedule.cron}
                  placeholder="0 8 * * 1"
                  onChange={(e) => patchSchedule({ cron: e.target.value })}
                />
              </SettingsField>
            )}

            <div className="grid gap-1 rounded-md bg-muted/50 px-3 py-2 text-xs" aria-live="polite">
              {preview && "error" in preview ? (
                <p className="text-destructive">{t("routines.invalid")}</p>
              ) : preview ? (
                <>
                  <p className="font-medium text-foreground">{preview.text}</p>
                  <p className="text-muted-foreground">
                    {preview.next.length > 0
                      ? `${t("routines.nextRuns")}: ${preview.next.map((n) => formatWhen(n, TZ, lang)).join(" · ")}`
                      : t("routines.noNextRun")}
                  </p>
                </>
              ) : (
                <p className="text-muted-foreground">…</p>
              )}
              <p className="text-muted-foreground/80">{t("routines.scheduleHint")}</p>
            </div>
          </div>

          <SettingsField id="routine-notify" label={t("routines.notify")} hint={t(`routines.notifyHint_${draft.notify}`)}>
            <SimpleSelect
              id="routine-notify"
              value={draft.notify}
              onChange={(v) => v && patch({ notify: v as RoutineNotify })}
              options={(["always", "problems", "never"] as const).map((n) => ({ value: n, label: t(`routines.notify_${n}`) }))}
            />
          </SettingsField>

          <div className="grid gap-3 sm:grid-cols-2">
            <SettingsField id="routine-model" label={t("routines.model")} hint={t("routines.modelHint")}>
              <SimpleSelect
                id="routine-model"
                value={draft.model}
                onChange={(v) => patch({ model: v })}
                options={[{ value: null, label: t("routines.modelDefault") }, ...(runtime?.models ?? []).map((m) => ({ value: m.id, label: m.label }))]}
              />
            </SettingsField>
            <SettingsField id="routine-minutes" label={t("routines.maxMinutes")} hint={t("routines.maxMinutesHint")}>
              <Input
                id="routine-minutes"
                type="number"
                min={1}
                max={240}
                value={draft.maxMinutes}
                onChange={(e) => patch({ maxMinutes: e.target.value })}
              />
            </SettingsField>
          </div>

          <label className="flex items-start gap-3 text-sm">
            <Switch className="mt-0.5" checked={draft.enabled} onCheckedChange={(enabled) => patch({ enabled })} />
            <span className="grid gap-0.5">
              {t("routines.enabled")}
              <span className="text-xs leading-relaxed text-muted-foreground">{t("routines.enabledHint")}</span>
            </span>
          </label>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={closeRoutineEditor}>
              {t("routines.cancel")}
            </Button>
            <Button type="submit" disabled={!valid || busy}>
              {busy && <LoaderIcon className="animate-spin" />}
              {t("routines.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** A single run has no cron form; start the custom schedule from a sensible weekly default. */
function cronStart(schedule: string): string {
  return /^\d{4}-/.test(schedule) ? "0 8 * * 1" : schedule;
}
