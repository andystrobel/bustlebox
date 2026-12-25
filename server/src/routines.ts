import { Cron } from "croner";
import type { Database } from "./db/database.ts";
import type { EventBus } from "./events.ts";
import type { SessionManager } from "./sessions.ts";
import type { Host } from "./hosts/types.ts";
import type { Routine, RoutineInput, RoutinePart, RoutineRun } from "./protocol.ts";
import { describeSchedule, formatWhen } from "./schedule-text.ts";
import { projectLink } from "./hub-mcp.ts";

export const DEFAULT_TIMEZONE = "Europe/Berlin";
/** How often the scheduler looks for due routines. */
const TICK_MS = 20_000;
/** A run more than this late counts as missed (the hub was not running), not as due. */
const LATE_AFTER_MS = 5 * 60_000;
/** Cap for missed times listed per routine. */
const MAX_MISSED = 20;
/** How many earlier runs a run gets to see. */
const PREVIOUS_RUNS = 3;

export class ScheduleError extends Error {}

/** A local date-time "YYYY-MM-DDTHH:MM" is a single run; anything else a 5-field cron expression. */
const ONCE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

function cronFor(schedule: string, timezone: string): Cron {
  const pattern = schedule.trim();
  if (!ONCE.test(pattern) && pattern.split(/\s+/).length !== 5) {
    throw new ScheduleError("schedule must be a 5-field cron expression (minute hour day month weekday) or YYYY-MM-DDTHH:MM");
  }
  try {
    return new Cron(ONCE.test(pattern) ? `${pattern}:00` : pattern, { timezone, paused: true });
  } catch (error) {
    throw new ScheduleError((error as Error).message);
  }
}

/** The next planned times after `after` (empty when there are none, e.g. a single run in the past). */
export function nextRuns(schedule: string, timezone: string, count: number, after = new Date()): number[] {
  const cron = cronFor(schedule, timezone);
  const out: number[] = [];
  let from: Date = after;
  while (out.length < count) {
    const next = cron.nextRun(from);
    if (!next) break;
    out.push(next.getTime());
    from = next;
  }
  return out;
}

export interface RoutineDeps {
  db: Database;
  bus: EventBus;
  sessions: SessionManager;
  host: (hostId: string) => Host | undefined;
  hostName: (hostId: string) => string;
  uiLanguage: () => string;
}

/**
 * The scheduler for routines (concept 3.14). It lives in the hub, which is
 * always on. Missed runs are never made up on their own: the agent asks.
 */
export class RoutineService {
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: RoutineDeps) {}

  start(): void {
    this.deps.db.recoverRoutineRuns();
    this.tick();
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  list(agentId?: string): Routine[] {
    return this.deps.db.listRoutines(agentId);
  }

  // ------------------------------------------------------------------ changes

  create(agentId: string, input: RoutineInput, origin: { createdBy: string; createdFrom: string | null }): Routine {
    const { db } = this.deps;
    this.assertProject(agentId, input.projectId);
    const timezone = DEFAULT_TIMEZONE;
    const schedule = input.schedule.trim();
    const enabled = input.enabled ?? true;
    const routine = db.insertRoutine({
      agentId,
      projectId: input.projectId,
      name: input.name.trim(),
      prompt: input.prompt.trim(),
      schedule,
      timezone,
      enabled,
      notify: input.notify ?? "always",
      model: input.model ?? null,
      maxMinutes: input.maxMinutes ?? 30,
      createdBy: origin.createdBy,
      createdFrom: origin.createdFrom,
      nextRunAt: enabled ? (nextRuns(schedule, timezone, 1)[0] ?? null) : null,
    });
    this.emit(routine);
    return routine;
  }

  update(id: string, patch: Partial<RoutineInput>): Routine {
    const { db } = this.deps;
    const before = this.must(id);
    if (patch.projectId) this.assertProject(before.agentId, patch.projectId);
    const schedule = patch.schedule?.trim() ?? before.schedule;
    const enabled = patch.enabled ?? before.enabled;
    const nextRunAt = enabled ? (nextRuns(schedule, before.timezone, 1)[0] ?? null) : null;
    const routine = db.updateRoutine(id, {
      ...(patch.projectId ? { projectId: patch.projectId } : {}),
      ...(patch.name ? { name: patch.name.trim() } : {}),
      ...(patch.prompt ? { prompt: patch.prompt.trim() } : {}),
      ...(patch.notify ? { notify: patch.notify } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.maxMinutes ? { maxMinutes: patch.maxMinutes } : {}),
      schedule,
      enabled,
      nextRunAt,
    });
    this.emit(routine);
    return routine;
  }

  delete(id: string): void {
    this.must(id);
    this.deps.db.deleteRoutine(id);
    this.deps.bus.emit({ type: "routine.deleted", routineId: id });
  }

  /** Re-sends a routine (e.g. after a run changed its last status). */
  private emit(routine: Routine): void {
    this.deps.bus.emit({ type: "routine.upserted", routine });
  }

  private must(id: string): Routine {
    const routine = this.deps.db.getRoutine(id);
    if (!routine) throw new ScheduleError("routine not found");
    return routine;
  }

  private assertProject(agentId: string, projectId: string): void {
    const project = this.deps.db.getProject(projectId);
    if (!project || project.agentId !== agentId) throw new ScheduleError("the project must belong to the routine's agent");
  }

  /** Validates a schedule and returns its next three times (for the editor's preview). */
  preview(schedule: string): number[] {
    return nextRuns(schedule, DEFAULT_TIMEZONE, 3);
  }

  // ------------------------------------------------------------------ running

  /** Starts a run now. "busy": the previous run is still going; "offline": the agent's computer is off. */
  runNow(id: string, trigger: "manual" | "catchup"): "started" | "busy" | "offline" {
    const result = this.fire(this.must(id), trigger, null);
    if (result === "started") this.settleMissedCards(id, "run");
    return result;
  }

  /** Open "missed runs" questions of a routine are answered once it ran anyway. */
  private settleMissedCards(routineId: string, decision: "run" | "skip"): void {
    const ids = new Set(
      this.deps.db
        .listRoutineRuns(routineId, 50)
        .filter((r) => r.status === "missed" && r.messageId)
        .map((r) => r.messageId!),
    );
    for (const messageId of ids) {
      this.deps.sessions.updatePart(
        messageId,
        (p) => p.type === "routine" && p.event === "missed" && (p.decision ?? "pending") === "pending",
        (p) => ({ ...(p as RoutinePart), decision }),
      );
    }
  }

  private tick(): void {
    const { db } = this.deps;
    const now = Date.now();
    for (const routine of db.listRoutines()) {
      if (!routine.enabled) continue;
      if (routine.nextRunAt === null) {
        // E.g. enabled before the hub knew a next time.
        const next = this.safeNext(routine, new Date(now));
        if (next !== null) this.emit(db.updateRoutine(routine.id, { nextRunAt: next }));
        continue;
      }
      if (routine.nextRunAt > now) continue;
      if (now - routine.nextRunAt > LATE_AFTER_MS) {
        // The hub was not running at that time: note every missed time, ask later.
        let at: number | null = routine.nextRunAt;
        let count = 0;
        while (at !== null && at <= now && count < MAX_MISSED) {
          this.record(routine, { trigger: "schedule", scheduledFor: at, status: "missed", reason: "hub_down" });
          count++;
          at = this.safeNext(routine, new Date(at));
        }
      } else {
        this.fire(routine, "schedule", routine.nextRunAt);
      }
      this.emit(db.updateRoutine(routine.id, { nextRunAt: this.safeNext(routine, new Date(now)) }));
    }
    this.reportMissed();
  }

  private safeNext(routine: Routine, after: Date): number | null {
    try {
      return nextRuns(routine.schedule, routine.timezone, 1, after)[0] ?? null;
    } catch {
      return null;
    }
  }

  private record(routine: Routine, run: Partial<RoutineRun> & Pick<RoutineRun, "trigger" | "status">): RoutineRun {
    const stored = this.deps.db.insertRoutineRun({
      routineId: routine.id,
      scheduledFor: null,
      startedAt: Date.now(),
      finishedAt: run.status === "running" ? null : Date.now(),
      reason: null,
      messageId: null,
      output: null,
      error: null,
      ...run,
    });
    this.deps.bus.emit({ type: "routine.run", run: stored });
    return stored;
  }

  private fire(routine: Routine, trigger: RoutineRun["trigger"], scheduledFor: number | null): "started" | "busy" | "offline" {
    const { db, sessions } = this.deps;
    const agent = db.getAgent(routine.agentId);
    if (!agent) return "offline";
    if (sessions.routineRunning(routine.id)) {
      if (trigger === "schedule") this.record(routine, { trigger, scheduledFor, status: "skipped", error: "previous run still running" });
      return "busy";
    }
    if (!this.deps.host(agent.hostId)?.online()) {
      if (trigger === "schedule") this.record(routine, { trigger, scheduledFor, status: "missed", reason: "offline" });
      return "offline";
    }
    const run = this.record(routine, { trigger, scheduledFor, status: "running" });
    const result = sessions.runRoutine({
      routineId: routine.id,
      runId: run.id,
      projectId: routine.projectId,
      agentId: routine.agentId,
      name: routine.name,
      prompt: this.prompt(routine, scheduledFor),
      model: routine.model,
      notify: routine.notify,
      maxMinutes: routine.maxMinutes,
      onDone: (done) => {
        const finished = db.updateRoutineRun(run.id, {
          finishedAt: Date.now(),
          status: done.status,
          messageId: done.messageId,
          output: done.output.slice(0, 20_000) || null,
          error: done.error,
        });
        this.deps.bus.emit({ type: "routine.run", run: finished });
        const current = db.getRoutine(routine.id);
        if (current) this.emit(current);
      },
    });
    if (result !== "started") {
      db.updateRoutineRun(run.id, { finishedAt: Date.now(), status: result === "busy" ? "skipped" : "missed" });
    }
    this.emit(db.getRoutine(routine.id) ?? routine);
    return result;
  }

  /** The task as the agent gets it on every run (concept 3.14: fresh session, previous results). */
  private prompt(routine: Routine, scheduledFor: number | null): string {
    const previous = this.deps.db
      .listRoutineRuns(routine.id, 10)
      .filter((r) => r.status === "done" || r.status === "attention" || r.status === "failed")
      .slice(0, PREVIOUS_RUNS)
      .reverse();
    const when = new Date(scheduledFor ?? Date.now()).toLocaleString("en-GB", { timeZone: routine.timezone, dateStyle: "full", timeStyle: "short" });
    const lines = [
      `[Routine run: "${routine.name}" (${scheduledFor ? `scheduled for ${when}` : `started by hand, ${when}`}, ${routine.timezone}). ` +
        "This is a recurring task the user set up. Do it now without asking for confirmation first. " +
        `You are working in the project it belongs to: ${projectLink(routine.projectId)}.]`,
    ];
    if (previous.length > 0) {
      lines.push(
        "[Your previous runs, oldest first:]\n" +
          previous
            .map((r) => `- ${new Date(r.startedAt).toISOString().slice(0, 16)} ${r.status}: ${(r.output ?? r.error ?? "").replace(/\s+/g, " ").slice(0, 400)}`)
            .join("\n"),
      );
    }
    lines.push(`Task:\n${routine.prompt}`);
    lines.push(
      "When you are done, write your result for the user, short and to the point. End your answer with one last line, " +
        'exactly "ROUTINE_STATUS: ok" when everything worked and nothing needs the user, or "ROUTINE_STATUS: attention" ' +
        "when something failed or you need a decision or answer from the user.",
    );
    return lines.join("\n\n");
  }

  // ------------------------------------------------------------------ missed runs

  /** Once the agent's computer is there, the agent asks about missed runs in the project (one message per routine). */
  reportMissed(): void {
    const { db, sessions } = this.deps;
    const byRoutine = new Map<string, RoutineRun[]>();
    for (const run of db.unreportedMissedRuns()) {
      byRoutine.set(run.routineId, [...(byRoutine.get(run.routineId) ?? []), run]);
    }
    for (const [routineId, runs] of byRoutine) {
      const routine = db.getRoutine(routineId);
      const agent = routine ? db.getAgent(routine.agentId) : undefined;
      if (!routine || !agent || !this.deps.host(agent.hostId)?.online()) continue;
      const times = runs.map((r) => r.scheduledFor ?? r.startedAt);
      const reasons = new Set(runs.map((r) => r.reason));
      const text = this.missedText(routine, times, reasons.size === 1 ? [...reasons][0]! : null, agent.hostId);
      const part: RoutinePart = { type: "routine", event: "missed", routineId, name: routine.name, missed: times, decision: "pending" };
      const message = sessions.postAgentMessage(routine.projectId, routine.agentId, [{ type: "text", text }, part]);
      for (const run of runs) {
        const updated = db.updateRoutineRun(run.id, { messageId: message.id });
        this.deps.bus.emit({ type: "routine.run", run: updated });
      }
    }
  }

  private missedText(routine: Routine, times: number[], reason: RoutineRun["reason"], hostId: string): string {
    const de = this.deps.uiLanguage().startsWith("de");
    const lang = de ? "de" : "en";
    const list = times.map((t) => formatWhen(t, routine.timezone, lang));
    const host = this.deps.hostName(hostId);
    if (de) {
      const why =
        reason === "offline" ? `weil der Rechner „${host}“ aus war` : reason === "hub_down" ? "weil der Hub nicht lief" : "weil Bustlebox nicht lief";
      const when = list.length === 1 ? `am ${list[0]}` : `an ${list.length} Terminen (${list.join("; ")})`;
      return `Die Routine „${routine.name}“ ist ${when} nicht gelaufen, ${why}. Soll ich sie jetzt noch ausführen?`;
    }
    const why =
      reason === "offline" ? `because the computer "${host}" was off` : reason === "hub_down" ? "because the hub was not running" : "because Bustlebox was not running";
    const when = list.length === 1 ? `on ${list[0]}` : `at ${list.length} times (${list.join("; ")})`;
    return `The routine "${routine.name}" did not run ${when}, ${why}. Should I run it now?`;
  }

  /** The user's answer on a "missed runs" card. */
  decideMissed(messageId: string, decision: "run" | "skip"): "started" | "busy" | "offline" | "skipped" {
    const { db, sessions } = this.deps;
    const message = db.getMessage(messageId);
    const part = message?.parts.find((p): p is RoutinePart => p.type === "routine" && p.event === "missed");
    if (!message || !part) throw new ScheduleError("card not found");
    if (part.decision && part.decision !== "pending") throw new ScheduleError("already decided");
    if (decision === "run") return this.runNow(part.routineId, "catchup");
    sessions.updatePart(
      messageId,
      (p) => p.type === "routine" && p.event === "missed",
      (p) => ({ ...(p as RoutinePart), decision }),
    );
    return "skipped";
  }

  /** One line for cards and tool answers: "every Monday at 08:00, next run …". */
  summary(routine: Routine): string {
    const lang = this.deps.uiLanguage().startsWith("de") ? "de" : "en";
    const next = routine.nextRunAt ? formatWhen(routine.nextRunAt, routine.timezone, lang) : null;
    return `${describeSchedule(routine.schedule, lang)}${next ? (lang === "de" ? `, nächster Lauf ${next}` : `, next run ${next}`) : ""}`;
  }
}
