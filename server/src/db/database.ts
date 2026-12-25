import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { RESTARTED } from "../protocol.ts";
import type {
  Agent,
  AttachmentRef,
  DeviceRole,
  RuntimeInfo,
  MemoryNote,
  Message,
  MessagePart,
  AccessProfileInfo,
  Routine,
  RoutineRun,
  SearchHit,
  Project,
  ProjectStatus,
  VoiceProvider,
  VoiceSession,
} from "../protocol.ts";

const MIGRATIONS: string[] = [
  `
  CREATE TABLE agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    system_prompt TEXT NOT NULL DEFAULT '',
    runtime TEXT NOT NULL,
    model TEXT,
    effort TEXT,
    response_style TEXT NOT NULL DEFAULT 'normal',
    response_language TEXT,
    default_folder TEXT,
    followup_mode TEXT NOT NULL DEFAULT 'steer',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE topics (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    folder TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_activity_at INTEGER NOT NULL
  );
  CREATE INDEX topics_agent ON topics(agent_id, status, last_activity_at);
  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    agent_id TEXT,
    parts TEXT NOT NULL,
    attachments TEXT NOT NULL DEFAULT '[]',
    mode TEXT,
    delivery TEXT,
    streaming INTEGER NOT NULL DEFAULT 0,
    model TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX messages_topic ON messages(topic_id, created_at);
  CREATE TABLE attachments (
    sha256 TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE runtime_sessions (
    id TEXT PRIMARY KEY,
    topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,
    runtime TEXT NOT NULL,
    runtime_session_id TEXT,
    folder TEXT NOT NULL,
    model TEXT,
    started_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    ended_at INTEGER,
    end_reason TEXT
  );
  CREATE INDEX runtime_sessions_topic ON runtime_sessions(topic_id, ended_at);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  `
  ALTER TABLE agents ADD COLUMN avatar TEXT;
  ALTER TABLE messages ADD COLUMN mentions TEXT NOT NULL DEFAULT '[]';
  `,
  `
  ALTER TABLE topics ADD COLUMN view TEXT NOT NULL DEFAULT 'timeline';
  `,
  `
  ALTER TABLE agents ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'auto';
  ALTER TABLE agents ADD COLUMN allowed_tools TEXT NOT NULL DEFAULT '[]';
  `,
  `
  ALTER TABLE topics ADD COLUMN last_read_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE topics ADD COLUMN last_agent_message_at INTEGER NOT NULL DEFAULT 0;
  UPDATE topics SET last_agent_message_at = COALESCE(
    (SELECT MAX(created_at) FROM messages WHERE messages.topic_id = topics.id AND role = 'agent'), 0);
  UPDATE topics SET last_read_at = last_agent_message_at;
  `,
  `
  CREATE TABLE memory_notes (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'note',
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    source TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    replaces TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX memory_notes_agent ON memory_notes(agent_id, status);
  CREATE TABLE topic_summaries (
    topic_id TEXT PRIMARY KEY REFERENCES topics(id) ON DELETE CASCADE,
    summary TEXT NOT NULL,
    upto_message_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE folder_trust (
    path TEXT PRIMARY KEY,
    trusted INTEGER NOT NULL,
    decided_at INTEGER NOT NULL
  );
  ALTER TABLE topics ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE topics ADD COLUMN branched_from_topic TEXT;
  ALTER TABLE topics ADD COLUMN branched_from_message TEXT;
  CREATE VIRTUAL TABLE messages_fts USING fts5(text, message_id UNINDEXED, topic_id UNINDEXED, tokenize = 'unicode61 remove_diacritics 2');
  INSERT INTO messages_fts(text, message_id, topic_id)
    SELECT (SELECT group_concat(json_extract(value, '$.text'), ' ') FROM json_each(messages.parts)
            WHERE json_extract(value, '$.type') = 'text'), id, topic_id
    FROM messages WHERE role != 'system';
  `,
  `
  ALTER TABLE messages ADD COLUMN quote TEXT;
  ALTER TABLE messages ADD COLUMN reactions TEXT NOT NULL DEFAULT '[]';
  `,
  `
  ALTER TABLE topics ADD COLUMN model TEXT;
  `,
  `
  -- Phase 2: several machines (concept 3.1, 3.18).
  CREATE TABLE hosts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    runtimes TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER
  );
  CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    roles TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    host_id TEXT,
    tailscale_user TEXT,
    tailscale_node TEXT,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER
  );
  -- NULL = the hub's own host (filled in on startup).
  ALTER TABLE agents ADD COLUMN host_id TEXT;
  CREATE TABLE folder_trust_v2 (
    host_id TEXT NOT NULL DEFAULT '',
    path TEXT NOT NULL,
    trusted INTEGER NOT NULL,
    decided_at INTEGER NOT NULL,
    PRIMARY KEY (host_id, path)
  );
  INSERT INTO folder_trust_v2 (host_id, path, trusted, decided_at) SELECT '', path, trusted, decided_at FROM folder_trust;
  DROP TABLE folder_trust;
  ALTER TABLE folder_trust_v2 RENAME TO folder_trust;
  `,
  // 7: order of agents in the sidebar (drag and drop); NULL = by creation, after the sorted ones.
  `ALTER TABLE agents ADD COLUMN position INTEGER;`,
  // Thinking effort per topic, like the model (null = the agent's).
  `ALTER TABLE topics ADD COLUMN effort TEXT;`,
  // Routines (concept 3.14): they belong to a topic and report there.
  `
  CREATE TABLE routines (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    schedule TEXT NOT NULL,
    timezone TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    notify TEXT NOT NULL DEFAULT 'always',
    model TEXT,
    max_minutes INTEGER NOT NULL DEFAULT 30,
    created_by TEXT NOT NULL,
    created_from TEXT,
    next_run_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX routines_agent ON routines(agent_id);
  CREATE TABLE routine_runs (
    id TEXT PRIMARY KEY,
    routine_id TEXT NOT NULL REFERENCES routines(id) ON DELETE CASCADE,
    trigger TEXT NOT NULL,
    scheduled_for INTEGER,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    status TEXT NOT NULL,
    reason TEXT,
    message_id TEXT,
    output TEXT,
    error TEXT
  );
  CREATE INDEX routine_runs_routine ON routine_runs(routine_id, started_at);
  -- A routine run has its own runtime session; the topic's own never resumes it.
  ALTER TABLE runtime_sessions ADD COLUMN routine_id TEXT;
  `,
  // Access profiles (concept 3.3). The three topic columns were for delegating
  // (task topics), which was taken out again on 2026-12-01; they stay unused.
  `
  ALTER TABLE topics ADD COLUMN delegated_from_topic TEXT;
  ALTER TABLE topics ADD COLUMN delegated_by TEXT;
  ALTER TABLE topics ADD COLUMN task_open INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE access_profiles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    host_id TEXT NOT NULL,
    region TEXT,
    extra_env TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  ALTER TABLE agents ADD COLUMN access_profile_id TEXT;
  `,
  // Accesses are free sets of variables now (template + runtime); old Bedrock rows are read as such.
  `ALTER TABLE access_profiles ADD COLUMN runtime TEXT NOT NULL DEFAULT 'claude';`,
  // Web push (phase 3): one subscription per browser/installed app, owned by a paired device.
  `
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    prefs TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
  // Topic instructions (like a channel canvas): the agents in the topic always know them.
  `
  ALTER TABLE topics ADD COLUMN instructions TEXT;
  ALTER TABLE topics ADD COLUMN instructions_updated_at INTEGER NOT NULL DEFAULT 0;
  `,
  // "Topic" becomes "project" (2026-12-01): tables, columns, indexes, kind and stored links.
  // RENAME keeps the rows, foreign keys and indexes; FTS5 columns can't be renamed, so that one is rebuilt.
  `
  ALTER TABLE topics RENAME TO projects;
  ALTER TABLE projects RENAME COLUMN branched_from_topic TO branched_from_project;
  ALTER TABLE projects RENAME COLUMN delegated_from_topic TO delegated_from_project;
  UPDATE projects SET kind = 'project' WHERE kind = 'topic';
  ALTER TABLE messages RENAME COLUMN topic_id TO project_id;
  ALTER TABLE runtime_sessions RENAME COLUMN topic_id TO project_id;
  ALTER TABLE routines RENAME COLUMN topic_id TO project_id;
  ALTER TABLE topic_summaries RENAME TO project_summaries;
  ALTER TABLE project_summaries RENAME COLUMN topic_id TO project_id;
  DROP INDEX topics_agent;
  CREATE INDEX projects_agent ON projects(agent_id, status, last_activity_at);
  DROP INDEX messages_topic;
  CREATE INDEX messages_project ON messages(project_id, created_at);
  DROP INDEX runtime_sessions_topic;
  CREATE INDEX runtime_sessions_project ON runtime_sessions(project_id, ended_at);
  DROP TABLE messages_fts;
  CREATE VIRTUAL TABLE messages_fts USING fts5(text, message_id UNINDEXED, project_id UNINDEXED, tokenize = 'unicode61 remove_diacritics 2');
  INSERT INTO messages_fts(text, message_id, project_id)
    SELECT (SELECT group_concat(json_extract(value, '$.text'), ' ') FROM json_each(messages.parts)
            WHERE json_extract(value, '$.type') = 'text'), id, project_id
    FROM messages WHERE role != 'system';
  UPDATE memory_notes SET source = REPLACE(source, 'bustlebox://topic/', 'bustlebox://project/')
    WHERE source LIKE '%bustlebox://topic/%';
  UPDATE memory_notes SET content = REPLACE(content, 'bustlebox://topic/', 'bustlebox://project/')
    WHERE content LIKE '%bustlebox://topic/%';
  UPDATE routines SET created_from = REPLACE(created_from, 'bustlebox://topic/', 'bustlebox://project/')
    WHERE created_from LIKE 'bustlebox://topic/%';
  `,
  // Agent workspace (knowledge base): every project gets a folder in it. The
  // agent's default folder is gone: projects that worked in it keep it as their own.
  `
  ALTER TABLE projects ADD COLUMN workspace_dir TEXT;
  UPDATE projects SET folder = (SELECT default_folder FROM agents WHERE agents.id = projects.agent_id)
    WHERE folder IS NULL AND (SELECT default_folder FROM agents WHERE agents.id = projects.agent_id) IS NOT NULL;
  UPDATE agents SET default_folder = NULL;
  `,
  // Order of an agent's projects in the sidebar (drag and drop); NULL = by creation, after the sorted ones.
  `ALTER TABLE projects ADD COLUMN position INTEGER;`,
  // Pinning projects was never built; the column was unused.
  `ALTER TABLE projects DROP COLUMN pinned;`,
  // Voice conversations (docs/voice.md): one row per call, its messages point to it.
  `
  CREATE TABLE voice_sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    summary TEXT,
    task_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX voice_sessions_project ON voice_sessions(project_id, started_at);
  ALTER TABLE messages ADD COLUMN voice_session_id TEXT REFERENCES voice_sessions(id) ON DELETE SET NULL;
  CREATE INDEX messages_voice ON messages(voice_session_id) WHERE voice_session_id IS NOT NULL;
  `,
  // Voice and speaking speed per agent and voice provider (JSON, docs/voice.md "Voices").
  `ALTER TABLE agents ADD COLUMN voices TEXT NOT NULL DEFAULT '{}';`,
  // At most one running call per project (two devices starting at once).
  `
  UPDATE voice_sessions SET ended_at = started_at WHERE ended_at IS NULL;
  CREATE UNIQUE INDEX voice_sessions_running ON voice_sessions(project_id) WHERE ended_at IS NULL;
  `,
  // Voice provider per agent (docs/voice.md, "Provider per agent"); NULL = the default.
  `ALTER TABLE agents ADD COLUMN voice_provider TEXT;`,
];

export interface PushPrefs {
  approvals: boolean;
  routines: boolean;
  replies: boolean;
}

export interface PushSubscriptionRow {
  endpoint: string;
  deviceId: string;
  p256dh: string;
  auth: string;
  prefs: PushPrefs;
}

type Row = Record<string, any>;

export interface RuntimeSessionRow {
  id: string;
  projectId: string;
  agentId: string;
  runtime: string;
  runtimeSessionId: string | null;
  folder: string;
  model: string | null;
  startedAt: number;
  lastUsedAt: number;
}

export class Database {
  readonly db: DatabaseSync;

  constructor(dataDir: string, file = "bustlebox.db") {
    this.db = new DatabaseSync(join(dataDir, file));
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  private migrate(): void {
    const current = (this.db.prepare("PRAGMA user_version").get() as Row).user_version as number;
    for (let v = current; v < MIGRATIONS.length; v++) {
      this.db.exec("BEGIN");
      try {
        this.db.exec(MIGRATIONS[v]!);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
  }

  // ---- agents ----

  listAgents(): Agent[] {
    return this.db.prepare("SELECT * FROM agents ORDER BY position IS NULL, position, created_at").all().map(toAgent);
  }

  /** Sidebar order: the given ids first, in this order; ids not listed keep their place after them. */
  setAgentOrder(ids: string[]): void {
    const update = this.db.prepare("UPDATE agents SET position = ? WHERE id = ?");
    this.db.exec("BEGIN");
    try {
      ids.forEach((id, index) => update.run(index, id));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getAgent(id: string): Agent | undefined {
    const row = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(id);
    return row ? toAgent(row) : undefined;
  }

  insertAgent(input: Omit<Agent, "id" | "createdAt" | "updatedAt" | "position" | "voices" | "voiceProvider"> & { voices?: Agent["voices"]; voiceProvider?: Agent["voiceProvider"] }): Agent {
    const now = Date.now();
    const agent: Agent = { ...input, voices: input.voices ?? {}, voiceProvider: input.voiceProvider ?? null, id: randomUUID(), position: null, createdAt: now, updatedAt: now };
    this.db
      .prepare(
        `INSERT INTO agents (id, name, avatar, system_prompt, runtime, model, effort, response_style,
          response_language, default_folder, followup_mode, permission_mode, allowed_tools, host_id, access_profile_id,
          voices, voice_provider, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        agent.id, agent.name, agent.avatar, agent.systemPrompt, agent.runtime, agent.model, agent.effort,
        agent.responseStyle, agent.responseLanguage, null, agent.followupMode,
        agent.permissionMode, JSON.stringify(agent.allowedTools), agent.hostId, agent.accessProfileId,
        JSON.stringify(agent.voices), agent.voiceProvider, now, now,
      );
    return agent;
  }

  updateAgent(id: string, patch: Partial<Omit<Agent, "id" | "createdAt" | "updatedAt" | "position">>): Agent {
    const existing = this.getAgent(id);
    if (!existing) throw new NotFoundError("agent");
    const agent: Agent = { ...existing, ...patch, updatedAt: Date.now() };
    this.db
      .prepare(
        `UPDATE agents SET name = ?, avatar = ?, system_prompt = ?, runtime = ?, model = ?, effort = ?,
          response_style = ?, response_language = ?, default_folder = ?, followup_mode = ?,
          permission_mode = ?, allowed_tools = ?, host_id = ?, access_profile_id = ?, voices = ?, voice_provider = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        agent.name, agent.avatar, agent.systemPrompt, agent.runtime, agent.model, agent.effort,
        agent.responseStyle, agent.responseLanguage, null, agent.followupMode,
        agent.permissionMode, JSON.stringify(agent.allowedTools), agent.hostId, agent.accessProfileId,
        JSON.stringify(agent.voices), agent.voiceProvider, agent.updatedAt, id,
      );
    return agent;
  }

  /** Deletes the agent with its projects (foreign keys); see deleteProject for the search index. */
  deleteAgent(id: string): MemoryNote[] {
    this.db.prepare("DELETE FROM messages_fts WHERE project_id IN (SELECT id FROM projects WHERE agent_id = ?)").run(id);
    this.db.prepare("DELETE FROM agents WHERE id = ?").run(id);
    return this.forgetProjectLinks();
  }

  /**
   * Housekeeping (also at every start): search-index rows of messages that no longer exist,
   * and links in memory notes to deleted projects. Returns the notes that changed.
   */
  cleanOrphans(): { searchRows: number; notes: MemoryNote[] } {
    const searchRows = Number(this.db.prepare("DELETE FROM messages_fts WHERE message_id NOT IN (SELECT id FROM messages)").run().changes);
    return { searchRows, notes: this.forgetProjectLinks() };
  }

  /**
   * Notes stay when their project is deleted (what the agent learned is its own), only the
   * dead links go: a dead source becomes empty, a markdown link keeps its text, a bare link
   * is removed. The note's date stays: this is no edit.
   */
  private forgetProjectLinks(): MemoryNote[] {
    const alive = new Set((this.db.prepare("SELECT id FROM projects").all() as Row[]).map((r) => r.id as string));
    const link = /bustlebox:\/\/project\/([\w-]+)/g;
    const dead = (text: string | null) => !!text && [...text.matchAll(link)].some((m) => !alive.has(m[1]!));
    const changed: MemoryNote[] = [];
    const rows = this.db.prepare("SELECT * FROM memory_notes WHERE source LIKE '%bustlebox://project/%' OR content LIKE '%bustlebox://project/%'").all();
    for (const note of rows.map(toMemory)) {
      if (!dead(note.source) && !dead(note.content)) continue;
      const source = dead(note.source) ? null : note.source;
      const content = note.content
        .replace(/\[([^\]]*)\]\((bustlebox:\/\/project\/([\w-]+)[^)]*)\)/g, (all, label: string, _url, id: string) => (alive.has(id) ? all : label))
        .replace(/<?bustlebox:\/\/project\/([\w-]+)(?:[?#][^\s)\]>"'`]*)?>?/g, (all, id: string) => (alive.has(id) ? all : ""))
        .replace(/(\S)[ \t]{2,}(?=\S)/g, "$1 ");
      this.db.prepare("UPDATE memory_notes SET source = ?, content = ? WHERE id = ?").run(source, content, note.id);
      changed.push({ ...note, source, content });
    }
    return changed;
  }

  // ---- projects ----

  listProjects(): StoredProject[] {
    return this.db
      .prepare("SELECT * FROM projects ORDER BY last_activity_at DESC")
      .all()
      .map(toProject);
  }

  /**
   * Sidebar order of one agent's projects: the given ids first, in this order.
   * Projects of other agents are ignored; projects not listed keep their place after them.
   */
  setProjectOrder(agentId: string, ids: string[]): void {
    const update = this.db.prepare("UPDATE projects SET position = ? WHERE id = ? AND agent_id = ?");
    this.db.exec("BEGIN");
    try {
      ids.forEach((id, index) => update.run(index, id, agentId));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getProject(id: string): StoredProject | undefined {
    const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id);
    return row ? toProject(row) : undefined;
  }

  insertProject(input: {
    agentId: string;
    title: string;
    kind: Project["kind"];
    folder: string | null;
    branchedFrom?: { projectId: string; messageId: string } | null;
  }) {
    const now = Date.now();
    const project = {
      id: randomUUID(),
      ...input,
      status: "active" as ProjectStatus,
      view: "timeline" as const,
      lastAgentMessageAt: 0,
      lastReadAt: 0,
      model: null,
      effort: null,
      instructions: null,
      instructionsUpdatedAt: 0,
      branchedFrom: input.branchedFrom ?? null,
      position: null,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    };
    this.db
      .prepare(
        `INSERT INTO projects (id, agent_id, title, kind, status, folder, created_at, updated_at, last_activity_at,
          branched_from_project, branched_from_message)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        project.id, project.agentId, project.title, project.kind, project.status, project.folder, now, now, now,
        project.branchedFrom?.projectId ?? null, project.branchedFrom?.messageId ?? null,
      );
    this.workspaceDir(project.id);
    return project;
  }

  /**
   * The project's folder name in its agent's workspace (projects/<dir>), fixed
   * once: renaming the project does not move it. Unique per agent.
   */
  workspaceDir(projectId: string): string {
    const row = this.db.prepare("SELECT agent_id, title, kind, workspace_dir FROM projects WHERE id = ?").get(projectId) as Row | undefined;
    if (!row) throw new NotFoundError("project");
    if (row.workspace_dir) return row.workspace_dir as string;
    const base = row.kind === "general" ? "general" : slugify(row.title as string);
    const taken = new Set(
      (this.db.prepare("SELECT workspace_dir FROM projects WHERE agent_id = ? AND workspace_dir IS NOT NULL").all(row.agent_id) as Row[]).map(
        (r) => r.workspace_dir as string,
      ),
    );
    // "general" is reserved for the general project; "shared" lives next to projects/.
    let dir = base;
    if (taken.has(dir) || (dir === "general" && row.kind !== "general")) dir = `${base.slice(0, 70)}-${projectId.replace(/-/g, "").slice(0, 6)}`;
    this.db.prepare("UPDATE projects SET workspace_dir = ? WHERE id = ?").run(dir, projectId);
    return dir;
  }

  updateProject(id: string, patch: Partial<Pick<Project, "title" | "status" | "folder" | "view" | "model" | "effort" | "instructions">>) {
    const existing = this.getProject(id);
    if (!existing) throw new NotFoundError("project");
    const now = Date.now();
    const instructionsChanged = "instructions" in patch && (patch.instructions ?? null) !== existing.instructions;
    const project = { ...existing, ...patch, updatedAt: now, ...(instructionsChanged ? { instructionsUpdatedAt: now } : {}) };
    this.db
      .prepare(
        `UPDATE projects SET title = ?, status = ?, folder = ?, view = ?, model = ?, effort = ?, instructions = ?,
         instructions_updated_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(project.title, project.status, project.folder, project.view, project.model, project.effort, project.instructions, project.instructionsUpdatedAt, project.updatedAt, id);
    return project;
  }

  markProjectRead(id: string, at: number): void {
    this.db.prepare("UPDATE projects SET last_read_at = MAX(last_read_at, ?) WHERE id = ?").run(at, id);
  }

  touchAgentMessage(projectId: string, at: number): void {
    this.db
      .prepare("UPDATE projects SET last_agent_message_at = MAX(last_agent_message_at, ?) WHERE id = ?")
      .run(at, projectId);
  }

  touchProject(id: string): void {
    this.db.prepare("UPDATE projects SET last_activity_at = ? WHERE id = ?").run(Date.now(), id);
  }

  /**
   * Deletes the project with everything that hangs on it (messages, calls, routines, summary,
   * sessions via foreign keys). The search index has no foreign key: its rows go explicitly,
   * or the text of deleted messages would stay in the database. Returns memory notes whose
   * links to the project were removed (the notes themselves stay).
   */
  deleteProject(id: string): MemoryNote[] {
    this.db.prepare("DELETE FROM messages_fts WHERE project_id = ?").run(id);
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    return this.forgetProjectLinks();
  }

  // ---- messages ----

  /** A page of older messages: the `limit` messages before `before`, oldest first. */
  listMessagesBefore(projectId: string, before: number, limit: number): Message[] {
    return this.db
      .prepare(
        `SELECT * FROM (SELECT * FROM messages WHERE project_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT ?)
         ORDER BY created_at ASC`,
      )
      .all(projectId, before, limit)
      .map(toMessage);
  }

  /** The `limit` messages from `at` on (inclusive), oldest first. */
  listMessagesAfter(projectId: string, at: number, limit: number): Message[] {
    return this.db
      .prepare("SELECT * FROM messages WHERE project_id = ? AND created_at >= ? ORDER BY created_at ASC LIMIT ?")
      .all(projectId, at, limit)
      .map(toMessage);
  }

  /** Projects an agent wrote in, including projects of other agents it took part in. */
  projectIdsWithAgent(agentId: string): string[] {
    return (this.db.prepare("SELECT DISTINCT project_id FROM messages WHERE agent_id = ?").all(agentId) as Array<{ project_id: string }>).map(
      (r) => r.project_id,
    );
  }

  /** Everything from `context` messages before `at` up to the newest message. */
  listMessagesFrom(projectId: string, at: number, context: number): Message[] {
    return [
      ...this.listMessagesBefore(projectId, at, context),
      ...this.db
        .prepare("SELECT * FROM messages WHERE project_id = ? AND created_at >= ? ORDER BY created_at ASC")
        .all(projectId, at)
        .map(toMessage),
    ];
  }

  setReactions(id: string, reactions: Message["reactions"]): void {
    this.db.prepare("UPDATE messages SET reactions = ? WHERE id = ?").run(JSON.stringify(reactions), id);
  }

  /** Moves the read marker back (mark as unread). */
  setProjectReadAt(id: string, at: number): void {
    this.db.prepare("UPDATE projects SET last_read_at = ? WHERE id = ?").run(at, id);
  }

  listMessages(projectId: string, limit = 500): Message[] {
    return this.db
      .prepare(
        `SELECT * FROM (SELECT * FROM messages WHERE project_id = ? ORDER BY created_at DESC LIMIT ?)
         ORDER BY created_at ASC`,
      )
      .all(projectId, limit)
      .map(toMessage);
  }

  getMessage(id: string): Message | undefined {
    const row = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id);
    return row ? toMessage(row) : undefined;
  }

  insertMessage(
    input: Omit<Message, "id" | "createdAt" | "quote" | "reactions" | "voiceSessionId"> &
      Partial<Pick<Message, "quote" | "reactions" | "createdAt" | "voiceSessionId">>,
  ): Message {
    const message: Message = {
      ...input,
      quote: input.quote ?? null,
      reactions: input.reactions ?? [],
      voiceSessionId: input.voiceSessionId ?? null,
      id: randomUUID(),
      createdAt: input.createdAt ?? Date.now(),
    };
    this.db
      .prepare(
        `INSERT INTO messages (id, project_id, role, agent_id, parts, attachments, mentions, mode, delivery,
          streaming, model, quote, reactions, voice_session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.id, message.projectId, message.role, message.agentId, JSON.stringify(message.parts),
        JSON.stringify(message.attachments), JSON.stringify(message.mentions), message.mode, message.delivery,
        message.streaming ? 1 : 0, message.model, message.quote ? JSON.stringify(message.quote) : null,
        JSON.stringify(message.reactions ?? []), message.voiceSessionId, message.createdAt,
      );
    this.indexMessage(message);
    return message;
  }

  // --- Voice conversations (docs/voice.md) ---

  insertVoiceSession(input: { projectId: string; agentId: string; provider: VoiceProvider }): VoiceSession {
    const session: VoiceSession = {
      id: randomUUID(),
      projectId: input.projectId,
      agentId: input.agentId,
      provider: input.provider,
      startedAt: Date.now(),
      endedAt: null,
      summary: null,
      taskCount: 0,
    };
    this.db
      .prepare("INSERT INTO voice_sessions (id, project_id, agent_id, provider, started_at) VALUES (?, ?, ?, ?, ?)")
      .run(session.id, session.projectId, session.agentId, session.provider, session.startedAt);
    return session;
  }

  getVoiceSession(id: string): VoiceSession | undefined {
    const row = this.db.prepare("SELECT * FROM voice_sessions WHERE id = ?").get(id);
    return row ? toVoiceSession(row) : undefined;
  }

  /** Calls of a project, oldest first. */
  listVoiceSessions(projectId: string): VoiceSession[] {
    return this.db
      .prepare("SELECT * FROM voice_sessions WHERE project_id = ? ORDER BY started_at ASC")
      .all(projectId)
      .map(toVoiceSession);
  }

  /** The running call in a project, if any (at most one per project). */
  activeVoiceSession(projectId: string): VoiceSession | undefined {
    const row = this.db
      .prepare("SELECT * FROM voice_sessions WHERE project_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1")
      .get(projectId);
    return row ? toVoiceSession(row) : undefined;
  }

  /** Ends a call; ending twice keeps the first end time. Returns the stored session. */
  endVoiceSession(id: string, summary: string | null = null): VoiceSession {
    const at = Date.now();
    this.db
      .prepare("UPDATE voice_sessions SET ended_at = COALESCE(ended_at, ?), summary = COALESCE(?, summary) WHERE id = ?")
      .run(at, summary, id);
    const session = this.getVoiceSession(id);
    if (!session) throw new NotFoundError("voice session");
    return session;
  }

  /** Removes a call that never started (the provider refused the token); it has no messages. */
  deleteVoiceSession(id: string): void {
    this.db.prepare("DELETE FROM voice_sessions WHERE id = ?").run(id);
  }

  /** Ends every running call (hub start: nobody can still be connected to them). */
  endOpenVoiceSessions(): VoiceSession[] {
    const open = this.db.prepare("SELECT id FROM voice_sessions WHERE ended_at IS NULL").all() as Row[];
    return open.map((row) => this.endVoiceSession(row.id as string));
  }

  /** Ended calls without a summary since `since` (summaries to write again after a restart). */
  voiceSessionsWithoutSummary(since: number): VoiceSession[] {
    return (this.db.prepare("SELECT id FROM voice_sessions WHERE ended_at IS NOT NULL AND ended_at > ? AND summary IS NULL").all(since) as Row[]).map(
      (row) => this.getVoiceSession(row.id as string)!,
    );
  }

  countVoiceTask(id: string): VoiceSession {
    this.db.prepare("UPDATE voice_sessions SET task_count = task_count + 1 WHERE id = ?").run(id);
    const session = this.getVoiceSession(id);
    if (!session) throw new NotFoundError("voice session");
    return session;
  }

  /** Transcript lines and tasks of a call, oldest first. */
  listVoiceMessages(id: string): Message[] {
    return this.db
      .prepare("SELECT * FROM messages WHERE voice_session_id = ? ORDER BY created_at ASC")
      .all(id)
      .map(toMessage);
  }

  saveMessage(message: Message): void {
    this.db
      .prepare(
        `UPDATE messages SET parts = ?, attachments = ?, mentions = ?, delivery = ?, mode = ?, streaming = ?, model = ?, created_at = ? WHERE id = ?`,
      )
      .run(
        JSON.stringify(message.parts), JSON.stringify(message.attachments), JSON.stringify(message.mentions), message.delivery, message.mode,
        message.streaming ? 1 : 0, message.model, message.createdAt, message.id,
      );
    this.indexMessage(message);
  }

  private indexMessage(message: Message): void {
    this.db.prepare("DELETE FROM messages_fts WHERE message_id = ?").run(message.id);
    const text = message.role === "system" ? "" : messageText(message.parts);
    if (text) {
      this.db
        .prepare("INSERT INTO messages_fts (text, message_id, project_id) VALUES (?, ?, ?)")
        .run(text, message.id, message.projectId);
    }
  }

  /** Full-text search over messages (FTS5). Each word is matched as a prefix. */
  search(query: string, options: { projectIds?: string[]; limit?: number } = {}): SearchHit[] {
    const terms = query
      .split(/\s+/)
      .map((t) => t.replace(/["*^():]/g, ""))
      .filter(Boolean)
      .map((t) => `"${t}"*`);
    if (terms.length === 0 || options.projectIds?.length === 0) return [];
    // Filter by project inside the query, so hits in other projects cannot push the
    // relevant ones out of the limit.
    const scoped = options.projectIds ? "AND f.project_id IN (SELECT value FROM json_each(?))" : "";
    const params: Array<string | number> = [terms.join(" ")];
    if (options.projectIds) params.push(JSON.stringify(options.projectIds));
    params.push(options.limit ?? 50);
    const rows = this.db
      .prepare(
        `SELECT f.message_id, f.project_id, snippet(messages_fts, 0, '[', ']', ' … ', 12) AS snippet, m.created_at
         FROM messages_fts f JOIN messages m ON m.id = f.message_id
         WHERE messages_fts MATCH ? ${scoped} ORDER BY rank LIMIT ?`,
      )
      .all(...params) as Row[];
    return rows.map((r) => ({ projectId: r.project_id, messageId: r.message_id, snippet: r.snippet, createdAt: r.created_at }));
  }

  deleteMessage(id: string): void {
    this.db.prepare("DELETE FROM messages WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM messages_fts WHERE message_id = ?").run(id);
  }

  // ---- memory ----

  listMemory(agentId?: string): MemoryNote[] {
    const rows = agentId
      ? this.db.prepare("SELECT * FROM memory_notes WHERE agent_id = ? ORDER BY kind, title").all(agentId)
      : this.db.prepare("SELECT * FROM memory_notes ORDER BY agent_id, kind, title").all();
    return rows.map(toMemory);
  }

  getMemory(id: string): MemoryNote | undefined {
    const row = this.db.prepare("SELECT * FROM memory_notes WHERE id = ?").get(id);
    return row ? toMemory(row) : undefined;
  }

  findMemoryByTitle(agentId: string, title: string): MemoryNote | undefined {
    const row = this.db
      .prepare("SELECT * FROM memory_notes WHERE agent_id = ? AND status = 'active' AND lower(title) = lower(?)")
      .get(agentId, title.trim());
    return row ? toMemory(row) : undefined;
  }

  insertMemory(input: Omit<MemoryNote, "id" | "createdAt" | "updatedAt">): MemoryNote {
    const now = Date.now();
    const note: MemoryNote = { ...input, id: randomUUID(), createdAt: now, updatedAt: now };
    this.db
      .prepare(
        `INSERT INTO memory_notes (id, agent_id, kind, title, content, source, status, replaces, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(note.id, note.agentId, note.kind, note.title, note.content, note.source, note.status, note.replaces, now, now);
    return note;
  }

  updateMemory(id: string, patch: Partial<Pick<MemoryNote, "kind" | "title" | "content" | "source" | "status" | "replaces">>): MemoryNote {
    const existing = this.getMemory(id);
    if (!existing) throw new NotFoundError("memory note");
    const note = { ...existing, ...patch, updatedAt: Date.now() };
    this.db
      .prepare(
        "UPDATE memory_notes SET kind = ?, title = ?, content = ?, source = ?, status = ?, replaces = ?, updated_at = ? WHERE id = ?",
      )
      .run(note.kind, note.title, note.content, note.source, note.status, note.replaces, note.updatedAt, id);
    return note;
  }

  deleteMemory(id: string): void {
    this.db.prepare("DELETE FROM memory_notes WHERE id = ?").run(id);
  }

  // ---- summaries ----

  getSummary(projectId: string): { summary: string; uptoMessageAt: number; updatedAt: number } | undefined {
    const row = this.db.prepare("SELECT * FROM project_summaries WHERE project_id = ?").get(projectId) as Row | undefined;
    return row ? { summary: row.summary, uptoMessageAt: row.upto_message_at, updatedAt: row.updated_at } : undefined;
  }

  setSummary(projectId: string, summary: string, uptoMessageAt: number): void {
    this.db
      .prepare(
        `INSERT INTO project_summaries (project_id, summary, upto_message_at, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET summary = excluded.summary, upto_message_at = excluded.upto_message_at,
           updated_at = excluded.updated_at`,
      )
      .run(projectId, summary, uptoMessageAt, Date.now());
  }

  /** created_at of the newest non-system message in a project. */
  lastMessageAt(projectId: string): number {
    const row = this.db
      .prepare("SELECT MAX(created_at) AS at FROM messages WHERE project_id = ? AND role != 'system'")
      .get(projectId) as Row | undefined;
    return (row?.at as number | null) ?? 0;
  }

  // ---- folder trust ----

  getTrust(hostId: string, path: string): boolean | undefined {
    const row = this.db.prepare("SELECT trusted FROM folder_trust WHERE host_id = ? AND path = ?").get(hostId, path) as Row | undefined;
    return row ? row.trusted === 1 : undefined;
  }

  setTrust(hostId: string, path: string, trusted: boolean): void {
    this.db
      .prepare(
        `INSERT INTO folder_trust (host_id, path, trusted, decided_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(host_id, path) DO UPDATE SET trusted = excluded.trusted, decided_at = excluded.decided_at`,
      )
      .run(hostId, path, trusted ? 1 : 0, Date.now());
  }

  listTrust(): Array<{ hostId: string; path: string; trusted: boolean; decidedAt: number }> {
    return (this.db.prepare("SELECT * FROM folder_trust ORDER BY host_id, path").all() as Row[]).map((r) => ({
      hostId: r.host_id,
      path: r.path,
      trusted: r.trusted === 1,
      decidedAt: r.decided_at,
    }));
  }

  deleteTrust(hostId: string, path: string): void {
    this.db.prepare("DELETE FROM folder_trust WHERE host_id = ? AND path = ?").run(hostId, path);
  }

  // ---- hosts and devices (concept 3.18) ----

  /** Gives rows without a host (created before Phase 2, or by this hub) the hub's own host. */
  claimUnassigned(hostId: string): void {
    this.db.prepare("UPDATE agents SET host_id = ? WHERE host_id IS NULL OR host_id = ''").run(hostId);
    this.db.prepare("UPDATE OR IGNORE folder_trust SET host_id = ? WHERE host_id = ''").run(hostId);
    this.db.prepare("DELETE FROM folder_trust WHERE host_id = ''").run();
  }

  listHosts(): HostRow[] {
    return (this.db.prepare("SELECT * FROM hosts ORDER BY created_at").all() as Row[]).map(toHost);
  }

  getHost(id: string): HostRow | undefined {
    const row = this.db.prepare("SELECT * FROM hosts WHERE id = ?").get(id) as Row | undefined;
    return row ? toHost(row) : undefined;
  }

  upsertHost(host: { id: string; name: string; runtimes?: RuntimeInfo[]; lastSeenAt?: number | null }): HostRow {
    const existing = this.getHost(host.id);
    const runtimes = JSON.stringify(host.runtimes ?? existing?.runtimes ?? []);
    const lastSeen = host.lastSeenAt !== undefined ? host.lastSeenAt : (existing?.lastSeenAt ?? null);
    this.db
      .prepare(
        `INSERT INTO hosts (id, name, runtimes, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, runtimes = excluded.runtimes, last_seen_at = excluded.last_seen_at`,
      )
      .run(host.id, host.name, runtimes, existing?.createdAt ?? Date.now(), lastSeen);
    return this.getHost(host.id)!;
  }

  deleteHost(id: string): void {
    this.db.prepare("DELETE FROM hosts WHERE id = ?").run(id);
  }

  listDevices(): DeviceRow[] {
    return (this.db.prepare("SELECT * FROM devices ORDER BY created_at").all() as Row[]).map(toDevice);
  }

  deviceByTokenHash(hash: string): DeviceRow | undefined {
    const row = this.db.prepare("SELECT * FROM devices WHERE token_hash = ?").get(hash) as Row | undefined;
    return row ? toDevice(row) : undefined;
  }

  insertDevice(device: Omit<DeviceRow, "createdAt" | "lastSeenAt">): DeviceRow {
    this.db
      .prepare(
        `INSERT INTO devices (id, name, roles, token_hash, host_id, tailscale_user, tailscale_node, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(device.id, device.name, JSON.stringify(device.roles), device.tokenHash, device.hostId, device.tailscaleUser, device.tailscaleNode, Date.now());
    return toDevice(this.db.prepare("SELECT * FROM devices WHERE id = ?").get(device.id) as Row);
  }

  /** A host device is bound to the first host id it announces. */
  bindDeviceHost(id: string, hostId: string): void {
    this.db.prepare("UPDATE devices SET host_id = ? WHERE id = ? AND host_id IS NULL").run(hostId, id);
  }

  touchDevice(id: string): void {
    this.db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(Date.now(), id);
  }

  deleteDevice(id: string): void {
    this.db.prepare("DELETE FROM devices WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM push_subscriptions WHERE device_id = ?").run(id);
  }

  // ---- web push ----

  savePushSubscription(sub: PushSubscriptionRow): void {
    this.db
      .prepare(
        `INSERT INTO push_subscriptions (endpoint, device_id, p256dh, auth, prefs, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET device_id = excluded.device_id, p256dh = excluded.p256dh, auth = excluded.auth, prefs = excluded.prefs`,
      )
      .run(sub.endpoint, sub.deviceId, sub.p256dh, sub.auth, JSON.stringify(sub.prefs), Date.now());
  }

  listPushSubscriptions(): PushSubscriptionRow[] {
    return (this.db.prepare("SELECT * FROM push_subscriptions").all() as Row[]).map((r) => ({
      endpoint: r.endpoint,
      deviceId: r.device_id,
      p256dh: r.p256dh,
      auth: r.auth,
      prefs: JSON.parse(r.prefs),
    }));
  }

  deletePushSubscription(endpoint: string): void {
    this.db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint);
  }

  /** Consistent copy of the database (VACUUM INTO). */
  snapshotTo(path: string): void {
    this.db.prepare("VACUUM INTO ?").run(path);
  }

  /**
   * User messages a restart cut off: still waiting or delivered but never
   * answered, from the last hours. They go to their agents again.
   */
  unansweredUserMessages(withinMs: number): Message[] {
    return this.db
      .prepare("SELECT * FROM messages WHERE role = 'user' AND delivery IN ('queued', 'delivered') AND created_at > ? ORDER BY created_at ASC")
      .all(Date.now() - withinMs)
      .map(toMessage);
  }

  /** On startup: anything that was streaming or pending died with the old process. */
  recoverAfterRestart(): Message[] {
    // Too old to send again after a restart.
    this.db
      .prepare("UPDATE messages SET delivery = 'cancelled' WHERE role = 'user' AND delivery = 'queued' AND created_at < ?")
      .run(Date.now() - 6 * 60 * 60 * 1000);
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE streaming = 1 OR delivery = 'queued' OR parts LIKE '%"status":"pending"%'
           OR parts LIKE '%"status":"running"%'`,
      )
      .all()
      .map(toMessage);
    for (const message of rows) {
      message.streaming = false;
      // Queued user messages are sent again after the restart (resumeAfterRestart).
      if (message.role === "agent" && !message.parts.some((p) => p.type === "error")) {
        message.parts = [...message.parts, { type: "error", text: RESTARTED }];
      }
      message.parts = message.parts.map((part) => {
        if (part.type === "approval" && part.status === "pending") return { ...part, status: "expired" };
        if (part.type === "tool" && part.status === "running") return { ...part, status: "error" };
        return part;
      });
      this.saveMessage(message);
    }
    return rows;
  }

  /** Messages after a point in time, oldest first. */
  messagesSince(projectId: string, since: number): Message[] {
    return this.db
      .prepare("SELECT * FROM messages WHERE project_id = ? AND created_at > ? ORDER BY created_at ASC")
      .all(projectId, since)
      .map(toMessage);
  }

  /** created_at of the last message an agent wrote in a project, or 0. */
  lastAgentMessageAt(projectId: string, agentId: string): number {
    const row = this.db
      // What the voice said in a call is no reply of the agent's session.
      .prepare(`SELECT MAX(created_at) AS at FROM messages WHERE project_id = ? AND role = 'agent' AND agent_id = ? AND parts NOT LIKE '%"type":"voice"%'`)
      .get(projectId, agentId) as Row | undefined;
    return (row?.at as number | null) ?? 0;
  }

  getSetting(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as Row | undefined)?.value;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  // ---- attachments ----

  upsertAttachment(ref: AttachmentRef): void {
    this.db
      .prepare(
        `INSERT INTO attachments (sha256, name, mime, size, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(sha256) DO NOTHING`,
      )
      .run(ref.sha256, ref.name, ref.mime, ref.size, Date.now());
  }

  listAttachments(): AttachmentRef[] {
    return (this.db.prepare("SELECT sha256, name, mime, size FROM attachments").all() as Row[]).map((r) => ({
      sha256: r.sha256,
      name: r.name,
      mime: r.mime,
      size: r.size,
    }));
  }

  /** Attachments in a project's messages. */
  projectAttachments(projectId: string): string[] {
    return (
      this.db
        .prepare("SELECT DISTINCT json_extract(value, '$.sha256') AS sha FROM messages, json_each(messages.attachments) WHERE project_id = ?")
        .all(projectId) as Row[]
    )
      .map((r) => r.sha as string)
      .filter((sha) => /^[a-f0-9]{64}$/.test(sha ?? ""));
  }

  /** Still used anywhere: a message, an avatar or a setting (profile picture). */
  attachmentInUse(sha256: string): boolean {
    const like = `%${sha256}%`;
    return !!this.db
      .prepare(
        `SELECT 1 FROM messages WHERE attachments LIKE ? OR parts LIKE ?
         UNION ALL SELECT 1 FROM agents WHERE avatar = ?
         UNION ALL SELECT 1 FROM settings WHERE value = ? LIMIT 1`,
      )
      .get(like, like, sha256, sha256);
  }

  /** Attachments no message, avatar or setting uses and that are older than `before` (ms). */
  unusedAttachments(before: number): string[] {
    return (this.db.prepare("SELECT sha256 FROM attachments WHERE created_at < ?").all(before) as Row[])
      .map((r) => r.sha256 as string)
      .filter((sha) => !this.attachmentInUse(sha));
  }

  deleteAttachment(sha256: string): void {
    this.db.prepare("DELETE FROM attachments WHERE sha256 = ?").run(sha256);
  }

  /** Every CLI session of a project (or of an agent), also ended ones, to delete their transcripts. */
  runtimeSessionRefs(filter: { projectId?: string; agentId?: string }): Array<{ agentId: string; runtime: string; id: string; folder: string }> {
    const rows = (
      filter.projectId
        ? this.db.prepare("SELECT agent_id, runtime, runtime_session_id, folder FROM runtime_sessions WHERE project_id = ?").all(filter.projectId)
        : this.db.prepare("SELECT agent_id, runtime, runtime_session_id, folder FROM runtime_sessions WHERE agent_id = ?").all(filter.agentId ?? "")
    ) as Row[];
    return rows.filter((r) => r.runtime_session_id).map((r) => ({ agentId: r.agent_id, runtime: r.runtime, id: r.runtime_session_id, folder: r.folder }));
  }

  getAttachment(sha256: string): AttachmentRef | undefined {
    const row = this.db.prepare("SELECT * FROM attachments WHERE sha256 = ?").get(sha256) as Row | undefined;
    return row ? { sha256: row.sha256, name: row.name, mime: row.mime, size: row.size } : undefined;
  }

  // ---- runtime sessions ----

  activeRuntimeSession(projectId: string, agentId: string): RuntimeSessionRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM runtime_sessions WHERE project_id = ? AND agent_id = ? AND ended_at IS NULL AND routine_id IS NULL
         ORDER BY started_at DESC LIMIT 1`,
      )
      .get(projectId, agentId) as Row | undefined;
    return row ? toRuntimeSession(row) : undefined;
  }

  insertRuntimeSession(input: Omit<RuntimeSessionRow, "id" | "startedAt" | "lastUsedAt">, routineId: string | null = null): RuntimeSessionRow {
    const now = Date.now();
    const row: RuntimeSessionRow = { ...input, id: randomUUID(), startedAt: now, lastUsedAt: now };
    this.db
      .prepare(
        `INSERT INTO runtime_sessions (id, project_id, agent_id, runtime, runtime_session_id, folder,
          model, started_at, last_used_at, routine_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.id, row.projectId, row.agentId, row.runtime, row.runtimeSessionId, row.folder, row.model, now, now, routineId);
    return row;
  }

  updateRuntimeSession(id: string, patch: { runtimeSessionId?: string; model?: string | null }): void {
    if (patch.runtimeSessionId !== undefined) {
      this.db.prepare("UPDATE runtime_sessions SET runtime_session_id = ? WHERE id = ?").run(patch.runtimeSessionId, id);
    }
    if (patch.model !== undefined) {
      this.db.prepare("UPDATE runtime_sessions SET model = ? WHERE id = ?").run(patch.model, id);
    }
    this.db.prepare("UPDATE runtime_sessions SET last_used_at = ? WHERE id = ?").run(Date.now(), id);
  }

  endRuntimeSession(id: string, reason: string): void {
    this.db
      .prepare("UPDATE runtime_sessions SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL")
      .run(Date.now(), reason, id);
  }

  endRuntimeSessionsForProject(projectId: string, reason: string): void {
    this.db
      .prepare("UPDATE runtime_sessions SET ended_at = ?, end_reason = ? WHERE project_id = ? AND ended_at IS NULL")
      .run(Date.now(), reason, projectId);
  }

  // ---- access profiles (concept 3.3) ----

  listAccessProfiles(): StoredAccess[] {
    return (this.db.prepare("SELECT * FROM access_profiles ORDER BY created_at").all() as Row[]).map(toAccessProfile);
  }

  getAccessProfile(id: string): StoredAccess | undefined {
    const row = this.db.prepare("SELECT * FROM access_profiles WHERE id = ?").get(id) as Row | undefined;
    return row ? toAccessProfile(row) : undefined;
  }

  insertAccessProfile(input: Pick<StoredAccess, "name" | "template" | "runtime" | "hostId" | "variables">): StoredAccess {
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO access_profiles (id, name, kind, runtime, host_id, region, extra_env, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)",
      )
      .run(id, input.name, input.template, input.runtime, input.hostId, JSON.stringify(input.variables), now, now);
    return this.getAccessProfile(id)!;
  }

  updateAccessProfile(id: string, patch: Partial<Pick<StoredAccess, "name" | "variables">>): StoredAccess {
    const existing = this.getAccessProfile(id);
    if (!existing) throw new NotFoundError("access profile");
    const p = { ...existing, ...patch };
    // The variables are written in the new list form; region is folded into them.
    this.db
      .prepare("UPDATE access_profiles SET name = ?, region = NULL, extra_env = ?, updated_at = ? WHERE id = ?")
      .run(p.name, JSON.stringify(p.variables), Date.now(), id);
    return this.getAccessProfile(id)!;
  }

  deleteAccessProfile(id: string): void {
    this.db.prepare("UPDATE agents SET access_profile_id = NULL WHERE access_profile_id = ?").run(id);
    this.db.prepare("DELETE FROM access_profiles WHERE id = ?").run(id);
  }

  // ---- routines (concept 3.14) ----

  listRoutines(agentId?: string): Routine[] {
    const rows = agentId
      ? this.db.prepare(`${ROUTINE_SELECT} WHERE r.agent_id = ? ORDER BY r.created_at`).all(agentId)
      : this.db.prepare(`${ROUTINE_SELECT} ORDER BY r.created_at`).all();
    return (rows as Row[]).map(toRoutine);
  }

  getRoutine(id: string): Routine | undefined {
    const row = this.db.prepare(`${ROUTINE_SELECT} WHERE r.id = ?`).get(id) as Row | undefined;
    return row ? toRoutine(row) : undefined;
  }

  insertRoutine(input: Omit<Routine, "id" | "createdAt" | "updatedAt" | "lastRunAt" | "lastStatus">): Routine {
    const now = Date.now();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO routines (id, agent_id, project_id, name, prompt, schedule, timezone, enabled, notify, model,
          max_minutes, created_by, created_from, next_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, input.agentId, input.projectId, input.name, input.prompt, input.schedule, input.timezone, input.enabled ? 1 : 0,
        input.notify, input.model, input.maxMinutes, input.createdBy, input.createdFrom, input.nextRunAt, now, now,
      );
    return this.getRoutine(id)!;
  }

  updateRoutine(
    id: string,
    patch: Partial<Pick<Routine, "projectId" | "name" | "prompt" | "schedule" | "timezone" | "enabled" | "notify" | "model" | "maxMinutes" | "nextRunAt">>,
  ): Routine {
    const existing = this.getRoutine(id);
    if (!existing) throw new NotFoundError("routine");
    const r = { ...existing, ...patch, updatedAt: Date.now() };
    this.db
      .prepare(
        `UPDATE routines SET project_id = ?, name = ?, prompt = ?, schedule = ?, timezone = ?, enabled = ?, notify = ?,
          model = ?, max_minutes = ?, next_run_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(r.projectId, r.name, r.prompt, r.schedule, r.timezone, r.enabled ? 1 : 0, r.notify, r.model, r.maxMinutes, r.nextRunAt, r.updatedAt, id);
    return this.getRoutine(id)!;
  }

  deleteRoutine(id: string): void {
    this.db.prepare("DELETE FROM routines WHERE id = ?").run(id);
  }

  /** Routines of a project that goes away move to another project of the agent. */
  insertRoutineRun(input: Omit<RoutineRun, "id">): RoutineRun {
    const run: RoutineRun = { ...input, id: randomUUID() };
    this.db
      .prepare(
        `INSERT INTO routine_runs (id, routine_id, trigger, scheduled_for, started_at, finished_at, status, reason,
          message_id, output, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(run.id, run.routineId, run.trigger, run.scheduledFor, run.startedAt, run.finishedAt, run.status, run.reason, run.messageId, run.output, run.error);
    return run;
  }

  updateRoutineRun(id: string, patch: Partial<Pick<RoutineRun, "finishedAt" | "status" | "messageId" | "output" | "error">>): RoutineRun {
    const existing = this.getRoutineRun(id);
    if (!existing) throw new NotFoundError("routine run");
    const run = { ...existing, ...patch };
    this.db
      .prepare("UPDATE routine_runs SET finished_at = ?, status = ?, message_id = ?, output = ?, error = ? WHERE id = ?")
      .run(run.finishedAt, run.status, run.messageId, run.output, run.error, id);
    return run;
  }

  getRoutineRun(id: string): RoutineRun | undefined {
    const row = this.db.prepare("SELECT * FROM routine_runs WHERE id = ?").get(id) as Row | undefined;
    return row ? toRoutineRun(row) : undefined;
  }

  /** Newest runs first. */
  listRoutineRuns(routineId: string, limit = 30): RoutineRun[] {
    return (this.db
      .prepare("SELECT * FROM routine_runs WHERE routine_id = ? ORDER BY started_at DESC LIMIT ?")
      .all(routineId, limit) as Row[]).map(toRoutineRun);
  }

  /** Missed runs the user was not asked about yet. */
  unreportedMissedRuns(): RoutineRun[] {
    return (this.db
      .prepare("SELECT * FROM routine_runs WHERE status = 'missed' AND message_id IS NULL ORDER BY scheduled_for")
      .all() as Row[]).map(toRoutineRun);
  }

  /** Runs still "running" died with the old process. */
  recoverRoutineRuns(): void {
    this.db
      .prepare("UPDATE routine_runs SET status = 'failed', finished_at = ?, error = 'interrupted by a restart' WHERE status = 'running'")
      .run(Date.now());
  }

  close(): void {
    this.db.close();
  }
}

/** A variable as stored: secrets keep only where their value is in the Keychain. */
export interface StoredVariable {
  name: string;
  value: string;
  secret: boolean;
  /** Keychain item of a secret written before 2026-12-01 (service bustlebox-bedrock, account = profile id). */
  legacy?: boolean;
}

export interface StoredAccess {
  id: string;
  name: string;
  template: AccessProfileInfo["template"];
  runtime: AccessProfileInfo["runtime"];
  hostId: string;
  variables: StoredVariable[];
  createdAt: number;
  updatedAt: number;
}

function toAccessProfile(row: Row): StoredAccess {
  const stored = JSON.parse(row.extra_env ?? "[]") as StoredVariable[] | Record<string, string>;
  let variables: StoredVariable[];
  if (Array.isArray(stored)) {
    variables = stored;
  } else {
    // First form (Bedrock only): an object of extra variables, the region in its own column, the key in the Keychain.
    variables = [
      { name: "CLAUDE_CODE_USE_BEDROCK", value: "1", secret: false },
      ...(row.region ? [{ name: "AWS_REGION", value: row.region as string, secret: false }] : []),
      { name: "AWS_BEARER_TOKEN_BEDROCK", value: "", secret: true, legacy: true },
      ...Object.entries(stored)
        .filter(([name]) => !["CLAUDE_CODE_USE_BEDROCK", "AWS_REGION", "AWS_BEARER_TOKEN_BEDROCK"].includes(name))
        .map(([name, value]) => ({ name, value, secret: false })),
    ];
  }
  return {
    id: row.id,
    name: row.name,
    template: row.kind,
    runtime: row.runtime ?? "claude",
    hostId: row.host_id,
    variables,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const ROUTINE_SELECT = `SELECT r.*,
  (SELECT started_at FROM routine_runs x WHERE x.routine_id = r.id AND x.status != 'missed' ORDER BY started_at DESC LIMIT 1) AS last_run_at,
  (SELECT status FROM routine_runs x WHERE x.routine_id = r.id ORDER BY started_at DESC LIMIT 1) AS last_status
  FROM routines r`;

function toRoutine(row: Row): Routine {
  return {
    id: row.id,
    agentId: row.agent_id,
    projectId: row.project_id,
    name: row.name,
    prompt: row.prompt,
    schedule: row.schedule,
    timezone: row.timezone,
    enabled: row.enabled === 1,
    notify: row.notify,
    model: row.model ?? null,
    maxMinutes: row.max_minutes,
    createdBy: row.created_by,
    createdFrom: row.created_from ?? null,
    nextRunAt: row.next_run_at ?? null,
    lastRunAt: row.last_run_at ?? null,
    lastStatus: row.last_status ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toRoutineRun(row: Row): RoutineRun {
  return {
    id: row.id,
    routineId: row.routine_id,
    trigger: row.trigger,
    scheduledFor: row.scheduled_for ?? null,
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? null,
    status: row.status,
    reason: row.reason ?? null,
    messageId: row.message_id ?? null,
    output: row.output ?? null,
    error: row.error ?? null,
  };
}

export class NotFoundError extends Error {
  constructor(readonly entity: string) {
    super(`${entity} not found`);
  }
}

function toAgent(row: Row): Agent {
  return {
    id: row.id,
    name: row.name,
    avatar: row.avatar ?? null,
    systemPrompt: row.system_prompt,
    runtime: row.runtime,
    model: row.model,
    effort: row.effort,
    responseStyle: row.response_style,
    responseLanguage: row.response_language,
    followupMode: row.followup_mode,
    permissionMode: row.permission_mode ?? "auto",
    allowedTools: JSON.parse(row.allowed_tools ?? "[]"),
    hostId: row.host_id ?? "",
    accessProfileId: row.access_profile_id ?? null,
    position: row.position ?? null,
    voices: JSON.parse(row.voices ?? "{}"),
    voiceProvider: row.voice_provider ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface HostRow {
  id: string;
  name: string;
  runtimes: RuntimeInfo[];
  createdAt: number;
  lastSeenAt: number | null;
}

export interface DeviceRow {
  id: string;
  name: string;
  roles: DeviceRole[];
  tokenHash: string;
  /** The host this device runs (role "host"). */
  hostId: string | null;
  tailscaleUser: string | null;
  tailscaleNode: string | null;
  createdAt: number;
  lastSeenAt: number | null;
}

function toHost(row: Row): HostRow {
  return { id: row.id, name: row.name, runtimes: JSON.parse(row.runtimes ?? "[]"), createdAt: row.created_at, lastSeenAt: row.last_seen_at ?? null };
}

function toDevice(row: Row): DeviceRow {
  return {
    id: row.id,
    name: row.name,
    roles: JSON.parse(row.roles),
    tokenHash: row.token_hash,
    hostId: row.host_id ?? null,
    tailscaleUser: row.tailscale_user ?? null,
    tailscaleNode: row.tailscale_node ?? null,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at ?? null,
  };
}

export type StoredProject = Omit<Project, "activity" | "agentActivity" | "busySince" | "summary" | "summaryAt">;

function messageText(parts: MessagePart[]): string {
  return parts.map((p) => (p.type === "text" || p.type === "voice" ? p.text : "")).join(" ").trim();
}

function toMemory(row: Row): MemoryNote {
  return {
    id: row.id,
    agentId: row.agent_id,
    kind: row.kind,
    title: row.title,
    content: row.content,
    source: row.source,
    status: row.status,
    replaces: row.replaces,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** "Checkout-Redesign (Phase 2)" → "checkout-redesign-phase-2". */
export function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return slug || "project";
}

function toProject(row: Row): StoredProject {
  return {
    id: row.id,
    agentId: row.agent_id,
    title: row.title,
    kind: row.kind,
    status: row.status,
    folder: row.folder,
    view: row.view ?? "timeline",
    lastAgentMessageAt: row.last_agent_message_at ?? 0,
    lastReadAt: row.last_read_at ?? 0,
    model: row.model ?? null,
    effort: row.effort ?? null,
    instructions: row.instructions ?? null,
    instructionsUpdatedAt: row.instructions_updated_at ?? 0,
    branchedFrom: row.branched_from_project
      ? { projectId: row.branched_from_project, messageId: row.branched_from_message }
      : null,
    position: row.position ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastActivityAt: row.last_activity_at,
  };
}

function toMessage(row: Row): Message {
  return {
    id: row.id,
    projectId: row.project_id,
    role: row.role,
    agentId: row.agent_id,
    parts: JSON.parse(row.parts) as MessagePart[],
    attachments: JSON.parse(row.attachments) as AttachmentRef[],
    mentions: JSON.parse(row.mentions ?? "[]") as string[],
    mode: row.mode,
    delivery: row.delivery,
    streaming: row.streaming === 1,
    model: row.model,
    quote: row.quote ? (JSON.parse(row.quote) as Message["quote"]) : null,
    reactions: JSON.parse(row.reactions ?? "[]") as Message["reactions"],
    voiceSessionId: row.voice_session_id ?? null,
    createdAt: row.created_at,
  };
}

function toVoiceSession(row: Row): VoiceSession {
  return {
    id: row.id,
    projectId: row.project_id,
    agentId: row.agent_id,
    provider: row.provider,
    startedAt: row.started_at,
    endedAt: row.ended_at ?? null,
    summary: row.summary ?? null,
    taskCount: row.task_count,
  };
}

function toRuntimeSession(row: Row): RuntimeSessionRow {
  return {
    id: row.id,
    projectId: row.project_id,
    agentId: row.agent_id,
    runtime: row.runtime,
    runtimeSessionId: row.runtime_session_id,
    folder: row.folder,
    model: row.model,
    startedAt: row.started_at,
    lastUsedAt: row.last_used_at,
  };
}
