import type { Database, StoredProject } from "./db/database.ts";
import type { FilesStore } from "./files.ts";
import type { HostRegistry } from "./hosts/registry.ts";
import type { Agent } from "./protocol.ts";
import type { RuntimeSessionRef } from "./workspace.ts";

/** Work for a host that was offline when something was deleted; done when it connects again. */
type HostTask =
  | { hostId: string; kind: "workspace"; agentId: string; projectDir: string | null }
  | { hostId: string; kind: "sessions"; sessions: RuntimeSessionRef[] }
  /** The agent moved to another computer: its workspace follows (hostId = the old computer). */
  | { hostId: string; kind: "move"; agentId: string; toHostId: string };

const PENDING = "pending_host_cleanup";

/**
 * The agents' workspaces over their lifetime: moving with the agent to another
 * computer, and deleting. Deleting a project or an agent removes everything that belongs to it
 * (concept: agent workspace): the database rows (cascade), its folder in the
 * workspace, attachments nobody else uses and the CLIs' own transcripts.
 * The user's project folder is never touched; backups rotate out by themselves.
 */
export class WorkspaceService {
  constructor(
    private readonly db: Database,
    private readonly hosts: HostRegistry,
    private readonly files: FilesStore,
    /** The project's folder name in an agent's workspace. */
    private readonly workspaceDirFor: (agentId: string, project: StoredProject) => string,
  ) {
    hosts.onStatus(({ hostId, online }) => {
      if (online) void this.flush(hostId);
    });
  }

  /** The agent now runs on another computer: copy its workspace there, then remove the old one. */
  async moved(agentId: string, fromHostId: string, toHostId: string): Promise<void> {
    if (fromHostId === toHostId) return;
    // A move back before the first one happened cancels it.
    const pending = this.pending().filter((t) => !(t.kind === "move" && t.agentId === agentId));
    const earlier = this.pending().find((t) => t.kind === "move" && t.agentId === agentId);
    const from = earlier ? earlier.hostId : fromHostId;
    this.setPending(pending);
    if (from === toHostId) return;
    const task: HostTask = { hostId: from, kind: "move", agentId, toHostId };
    if (!(await this.run(task))) this.setPending([...this.pending(), task]);
  }

  /** Call before the project's rows are deleted; finishes in the background. */
  async project(project: StoredProject): Promise<void> {
    const sessions = this.db.runtimeSessionRefs({ projectId: project.id });
    // Owner and every guest that worked in the project.
    const agentIds = new Set([project.agentId, ...sessions.map((s) => s.agentId)]);
    const tasks: HostTask[] = [];
    for (const agentId of agentIds) {
      const agent = this.db.getAgent(agentId);
      if (!agent) continue;
      tasks.push({ hostId: agent.hostId, kind: "workspace", agentId, projectDir: this.workspaceDirFor(agentId, project) });
    }
    tasks.push(...this.sessionTasks(sessions));
    const attachments = this.db.projectAttachments(project.id);
    return this.finish(tasks, attachments);
  }

  /** Call before the agent and its projects are deleted. */
  async agent(agent: Agent): Promise<void> {
    const projects = this.db.listProjects().filter((p) => p.agentId === agent.id);
    const sessions = [
      ...this.db.runtimeSessionRefs({ agentId: agent.id }),
      ...projects.flatMap((p) => this.db.runtimeSessionRefs({ projectId: p.id })),
    ];
    const tasks: HostTask[] = [{ hostId: agent.hostId, kind: "workspace", agentId: agent.id, projectDir: null }];
    // Guests in its projects keep their own workspace, but not their notes on these projects.
    for (const project of projects) {
      for (const guestId of new Set(sessions.filter((s) => s.agentId !== agent.id).map((s) => s.agentId))) {
        const guest = this.db.getAgent(guestId);
        if (guest) tasks.push({ hostId: guest.hostId, kind: "workspace", agentId: guestId, projectDir: this.workspaceDirFor(guestId, project) });
      }
    }
    tasks.push(...this.sessionTasks(sessions));
    const attachments = projects.flatMap((p) => this.db.projectAttachments(p.id));
    return this.finish(tasks, attachments);
  }

  private sessionTasks(sessions: Array<RuntimeSessionRef & { agentId: string }>): HostTask[] {
    const byHost = new Map<string, RuntimeSessionRef[]>();
    for (const s of sessions) {
      const hostId = this.db.getAgent(s.agentId)?.hostId;
      if (!hostId) continue;
      byHost.set(hostId, [...(byHost.get(hostId) ?? []), { runtime: s.runtime, id: s.id, folder: s.folder }]);
    }
    return [...byHost].map(([hostId, list]) => ({ hostId, kind: "sessions" as const, sessions: list }));
  }

  /**
   * Host work runs now where the host is online and is queued otherwise.
   * Attachments go once the rows are gone (the caller deletes them right after).
   */
  private async finish(tasks: HostTask[], attachments: string[]): Promise<void> {
    const queued: HostTask[] = [];
    for (const task of tasks) {
      if (!(await this.run(task))) queued.push(task);
    }
    if (queued.length) this.setPending([...this.pending(), ...queued]);
    setTimeout(() => this.removeAttachments(attachments), 0);
  }

  private removeAttachments(shas: string[]): void {
    for (const sha of new Set(shas)) {
      if (this.db.attachmentInUse(sha)) continue;
      this.files.remove(sha);
      this.db.deleteAttachment(sha);
    }
  }

  /** true = done (or nothing to do), false = host offline or failed: try again later. */
  private async run(task: HostTask): Promise<boolean> {
    const host = this.hosts.get(task.hostId);
    if (!host?.online()) return false;
    try {
      if (task.kind === "workspace") await host.deleteWorkspace(task.agentId, task.projectDir);
      else if (task.kind === "sessions") {
        if (task.sessions.length) await host.deleteRuntimeSessions(task.sessions);
      } else {
        // Both computers must be online; the old copy goes only after the new one is in place.
        const target = this.hosts.get(task.toHostId);
        if (!target?.online()) return false;
        if (!this.db.getAgent(task.agentId)) return true;
        const data = await host.archiveWorkspace(task.agentId);
        if (data) await target.restoreWorkspace(task.agentId, data);
        await host.deleteWorkspace(task.agentId, null);
      }
      return true;
    } catch (error) {
      console.error("cleanup", task.kind, (error as Error)?.message ?? error);
      return false;
    }
  }

  private async flush(hostId: string): Promise<void> {
    const pending = this.pending();
    // Also moves waiting for this computer as the target.
    const mine = pending.filter((t) => t.hostId === hostId || (t.kind === "move" && t.toHostId === hostId));
    if (mine.length === 0) return;
    const failed: HostTask[] = [];
    for (const task of mine) if (!(await this.run(task))) failed.push(task);
    // Re-read: other deletions may have queued work meanwhile.
    const handled = new Set(mine.map((t) => JSON.stringify(t)));
    this.setPending([...this.pending().filter((t) => !handled.has(JSON.stringify(t))), ...failed]);
  }

  private pending(): HostTask[] {
    try {
      return JSON.parse(this.db.getSetting(PENDING) ?? "[]") as HostTask[];
    } catch {
      return [];
    }
  }

  private setPending(tasks: HostTask[]): void {
    this.db.setSetting(PENDING, JSON.stringify(tasks));
  }
}
