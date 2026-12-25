import { generateVAPIDKeys, sendNotification } from "web-push";
import type { Database, PushPrefs, PushSubscriptionRow } from "./db/database.ts";
import type { EventBus } from "./events.ts";
import type { Message, Project } from "./protocol.ts";

export type PushKind = keyof PushPrefs;
export const DEFAULT_PUSH_PREFS: PushPrefs = { approvals: true, routines: true, replies: true };

/** An answer counts as missed when it is still unread this long after it finished. */
const REPLY_GRACE_MS = 60_000;

/**
 * Web push to the phone (phase 3). Content stays short and neutral ("Milo is
 * waiting for your approval"): no message text, nothing from client work.
 */
export class PushService {
  private readonly keys: { publicKey: string; privateKey: string };
  private readonly sentApprovals = new Set<string>();
  private readonly replyTimers = new Map<string, NodeJS.Timeout>();
  private readonly lastActivity = new Map<string, string>();

  constructor(
    private readonly deps: { db: Database; bus: EventBus; subject: string; texts: () => PushTexts },
  ) {
    const stored = deps.db.getSetting("vapid_keys");
    this.keys = stored ? JSON.parse(stored) : generateVAPIDKeys();
    if (!stored) deps.db.setSetting("vapid_keys", JSON.stringify(this.keys));
    deps.bus.on((event) => {
      if (event.type === "message.upserted") this.onMessage(event.message);
      else if (event.type === "project.upserted") this.onProject(event.project);
      else if (event.type === "routine.run") this.onRoutineRun(event.run.routineId, event.run.status, event.run.finishedAt);
    });
  }

  get publicKey(): string {
    return this.keys.publicKey;
  }

  private agentName(id: string | null | undefined): string {
    return (id && this.deps.db.getAgent(id)?.name) || "Bustlebox";
  }

  /**
   * The agent's picture as the notification's large icon. Without one, Android
   * draws a circle with the first letter of the hub's address instead.
   */
  private agentIcon(id: string | null | undefined): string | undefined {
    const avatar = id ? this.deps.db.getAgent(id)?.avatar : null;
    return id && avatar ? `/api/push-icon/${id}?v=${avatar.slice(0, 12)}` : undefined;
  }

  private onMessage(message: Message): void {
    for (const part of message.parts) {
      if ((part.type === "approval" || part.type === "trust") && part.status === "pending" && !this.sentApprovals.has(part.id)) {
        this.sentApprovals.add(part.id);
        const name = this.agentName(message.agentId);
        void this.send("approvals", {
          title: name,
          body: this.deps.texts().approval(name),
          projectId: message.projectId,
          tag: `approval-${part.id}`,
          icon: this.agentIcon(message.agentId),
        });
      }
    }
  }

  /** A finished answer the user has not read after a short while. */
  private onProject(project: Project): void {
    const previous = this.lastActivity.get(project.id);
    this.lastActivity.set(project.id, project.activity);
    const unread = project.lastAgentMessageAt > project.lastReadAt;
    if (!unread) {
      clearTimeout(this.replyTimers.get(project.id));
      this.replyTimers.delete(project.id);
      return;
    }
    if (project.activity !== "idle" || !previous || previous === "idle") return;
    clearTimeout(this.replyTimers.get(project.id));
    this.replyTimers.set(
      project.id,
      setTimeout(() => {
        this.replyTimers.delete(project.id);
        const current = this.deps.db.getProject(project.id);
        if (!current || current.lastAgentMessageAt <= current.lastReadAt) return;
        // Routine answers are announced by onRoutineRun (they follow the routine's notify setting).
        const last = this.deps.db.listMessages(project.id, 1)[0];
        if (last?.parts.some((p) => p.type === "routine" && p.event === "run")) return;
        const agentId = last?.agentId ?? current.agentId;
        const name = this.agentName(agentId);
        void this.send("replies", {
          title: name,
          body: this.deps.texts().reply(name),
          projectId: project.id,
          tag: `reply-${project.id}`,
          icon: this.agentIcon(agentId),
        });
      }, REPLY_GRACE_MS),
    );
  }

  private onRoutineRun(routineId: string, status: string, finishedAt: number | null): void {
    if (!finishedAt) return;
    const routine = this.deps.db.getRoutine(routineId);
    if (!routine || routine.notify === "never") return;
    const problem = status === "attention" || status === "failed";
    if (routine.notify === "problems" && !problem) return;
    if (status !== "done" && !problem) return;
    const name = this.agentName(routine.agentId);
    const texts = this.deps.texts();
    void this.send("routines", {
      title: routine.name,
      body: problem ? texts.routineProblem(name) : texts.routineDone(name),
      projectId: routine.projectId,
      tag: `routine-${routineId}`,
      icon: this.agentIcon(routine.agentId),
    });
  }

  async send(kind: PushKind, note: { title: string; body: string; projectId?: string; tag: string; icon?: string }): Promise<number> {
    const subs = this.deps.db.listPushSubscriptions().filter((s) => s.prefs[kind]);
    const payload = JSON.stringify({
      title: note.title,
      body: note.body,
      tag: note.tag,
      icon: note.icon,
      url: note.projectId ? `/#project=${note.projectId}` : "/",
    });
    let delivered = 0;
    await Promise.all(subs.map(async (sub) => (await this.deliver(sub, payload)) && delivered++));
    return delivered;
  }

  /** A test message to one subscription (settings → "Send a test"). */
  async sendTo(sub: PushSubscriptionRow, title: string): Promise<boolean> {
    return this.deliver(sub, JSON.stringify({ title, body: this.deps.texts().test, tag: "test", url: "/" }));
  }

  private async deliver(sub: PushSubscriptionRow, payload: string): Promise<boolean> {
    try {
      await sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload, {
        vapidDetails: { subject: this.deps.subject, publicKey: this.keys.publicKey, privateKey: this.keys.privateKey },
        TTL: 60 * 60,
        urgency: "high",
      });
      return true;
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      // Gone: the app was removed or notifications were turned off on the phone.
      if (status === 404 || status === 410) this.deps.db.deletePushSubscription(sub.endpoint);
      else console.warn("push failed", status ?? (error as Error).message);
      return false;
    }
  }
}

export interface PushTexts {
  approval: (agent: string) => string;
  reply: (agent: string) => string;
  routineDone: (agent: string) => string;
  routineProblem: (agent: string) => string;
  test: string;
}

export function pushTexts(language: string): PushTexts {
  return language.startsWith("de")
    ? {
        approval: (a) => `${a} wartet auf deine Freigabe.`,
        reply: (a) => `${a} hat geantwortet.`,
        routineDone: (a) => `${a} hat die Routine erledigt.`,
        routineProblem: (a) => `${a} braucht dich bei der Routine.`,
        test: "So sehen Benachrichtigungen von Bustlebox aus.",
      }
    : {
        approval: (a) => `${a} is waiting for your approval.`,
        reply: (a) => `${a} replied.`,
        routineDone: (a) => `${a} finished the routine.`,
        routineProblem: (a) => `${a} needs you for the routine.`,
        test: "This is how Bustlebox notifications look.",
      };
}
