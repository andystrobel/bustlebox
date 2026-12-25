import { randomBytes } from "node:crypto";
import type { PortShare } from "./port-share.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { Database } from "./db/database.ts";
import type { EventBus } from "./events.ts";
import type { MemoryNote, MessagePart, Routine } from "./protocol.ts";
import type { RoutineService } from "./routines.ts";

export const HUB_MCP_NAME = "bustlebox";

export function projectLink(projectId: string, messageId?: string): string {
  return messageId ? `bustlebox://project/${projectId}?message=${messageId}` : `bustlebox://project/${projectId}`;
}

/** Accepts a project id or a bustlebox:// link (also the old bustlebox://topic/ form); returns ids. */
export function parseProjectRef(ref: string): { projectId: string; messageId?: string } | null {
  const link = ref.match(/^bustlebox:\/\/(?:project|topic)\/([\w-]+)(?:\?message=([\w-]+))?/);
  if (link) return { projectId: link[1]!, ...(link[2] ? { messageId: link[2] } : {}) };
  if (/^[\w-]{8,}$/.test(ref)) return { projectId: ref };
  return null;
}

export interface HubMcpDeps {
  db: Database;
  bus: EventBus;
  /** Makes sure a project's summary is current (runs the follow-up if needed). */
  freshSummary: (projectId: string) => Promise<string | null>;
  /** Set once the scheduler exists. */
  routines: () => RoutineService;
  /** Whether the agent's running turn in the project came from the user's own message. */
  turnByUser: (projectId: string, agentId: string) => boolean;
  /** Shows a card in the agent's running answer (or as a message of its own). */
  addAgentPart: (projectId: string, agentId: string, part: MessagePart, routineId?: string) => void;
  /** Tells all clients about a project the hub created (sidebar etc.). */
  projectCreated: (projectId: string) => void;
  /** Renames a project (sessions and clients updated). */
  renameProject: (projectId: string, title: string) => Promise<void>;
  /** Posts a message in the agent's name in a project (no turn, no tokens). */
  postMessage: (projectId: string, agentId: string, text: string) => string;
  /** Changes a project's instructions / an agent's own system prompt (session updates included). */
  setInstructions: (projectId: string, text: string | null) => Promise<void>;
  setSystemPrompt: (agentId: string, text: string) => Promise<void>;
  /** Copies a file from the agent's computer to the hub and attaches it to the agent's answer. */
  shareFile: (agentId: string, projectId: string, path: string, routineRunId: string | null) => Promise<{ name: string; size: number; sha256: string }>;
  /** The computer an agent runs on: name and whether it is connected. */
  hostState: (hostId: string) => { name: string; online: boolean };
  /** Shares a port on the agent's computer over Tailscale, or stops a share (by its HTTPS port). */
  sharePort: (agentId: string, action: "share" | "stop", port: number) => Promise<PortShare | null>;
  /** A text from a voice call's task into the chat; false when the running turn is not from a call. */
  postCallResult: (projectId: string, agentId: string, text: string) => boolean;
}

/**
 * The hub's own MCP server (concept 3.6/3.12): memory and project tools for the
 * agents, the same for Claude and Codex. Served on the hub's localhost port;
 * the caller (agent + project) is part of the URL, guarded by a per-process key.
 */
export class HubMcp {
  private readonly key = randomBytes(24).toString("hex");

  constructor(
    private readonly deps: HubMcpDeps,
    private readonly port: () => number,
  ) {}

  /** `routineRunId`: the caller is a routine run, not a conversation with the user. */
  url(agentId: string, projectId: string, routineRunId?: string): string {
    const run = routineRunId ? `&run=${routineRunId}` : "";
    return `http://127.0.0.1:${this.port()}/mcp/${agentId}/${projectId}?k=${this.key}${run}`;
  }

  /** Handles /mcp/<agentId>/<projectId>; returns false if the path is not ours. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const match = url.pathname.match(/^\/mcp\/([\w-]+)\/([\w-]+)$/);
    if (!match) return false;
    if (url.searchParams.get("k") !== this.key) {
      res.writeHead(401).end();
      return true;
    }
    const [, agentId, projectId] = match;
    if (!this.deps.db.getAgent(agentId!) || !this.deps.db.getProject(projectId!)) {
      res.writeHead(404).end();
      return true;
    }
    const run = url.searchParams.get("run");
    const server = this.build(agentId!, projectId!, run && /^[\w-]+$/.test(run) ? run : null);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
    return true;
  }

  private build(agentId: string, projectId: string, routineRunId: string | null): McpServer {
    const { db, bus } = this.deps;
    const server = new McpServer({ name: "bustlebox-hub", version: "0.1.0" });
    const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
    /** Own projects plus projects of other agents this agent took part in. */
    const knownProjects = () => {
      const joined = new Set(db.projectIdsWithAgent(agentId));
      return db.listProjects().filter((t) => t.agentId === agentId || joined.has(t.id));
    };
    const day = (at: number) => new Date(at).toISOString().slice(0, 10);
    const format = (n: MemoryNote) => `## ${n.title}${n.kind === "core" ? " (core)" : ""}\n${n.content}${n.source ? `\nSource: ${n.source}` : ""}`;

    server.registerTool(
      "memory_list",
      { description: "Lists your memory entries in Bustlebox (core entries are always in your context).", inputSchema: {} },
      async () => {
        const notes = db.listMemory(agentId).filter((n) => n.status === "active");
        if (notes.length === 0) return text("Your memory is empty.");
        return text(notes.map((n) => `- ${n.title}${n.kind === "core" ? " (core)" : ""}`).join("\n"));
      },
    );
    server.registerTool(
      "memory_read",
      {
        description: "Reads one memory entry by title, or all entries when no title is given.",
        inputSchema: { title: z.string().optional().describe("Title of the entry; omit to read everything.") },
      },
      async ({ title }) => {
        const notes = db.listMemory(agentId).filter((n) => n.status === "active");
        const picked = title ? notes.filter((n) => n.title.toLowerCase() === title.toLowerCase()) : notes;
        if (picked.length === 0) return text(title ? `No entry titled "${title}".` : "Your memory is empty.");
        return text(picked.map(format).join("\n\n"));
      },
    );
    server.registerTool(
      "memory_write",
      {
        description:
          "Saves something to your own Bustlebox memory (shared by all your projects): what the user asks you to remember, " +
          "or durable facts and decisions you learn. Writing an existing title replaces that entry. Use kind=core only for " +
          "a few short facts you need in most projects; things specific to one project or topic go into a note (default) " +
          "whose title starts with the project name.",
        inputSchema: {
          title: z.string().min(1).max(120).describe("Short title, e.g. 'User birthday'."),
          content: z.string().min(1).max(4000).describe("The fact, concise and self-contained."),
          kind: z.enum(["core", "note"]).optional().describe("core = always in context; note (default) = read on demand."),
        },
      },
      async ({ title, content, kind }) => {
        const source = projectLink(projectId);
        const existing = db.findMemoryByTitle(agentId, title);
        const note = existing
          ? db.updateMemory(existing.id, { content, source, ...(kind ? { kind } : {}) })
          : db.insertMemory({ agentId, kind: kind ?? "note", title: title.trim(), content, source, status: "active", replaces: null });
        bus.emit({ type: "memory.upserted", note });
        return text(`Saved "${note.title}" to your Bustlebox memory.`);
      },
    );
    server.registerTool(
      "projects_list",
      {
        description:
          "Lists your projects and the projects of other agents you took part in: title, status, last activity, link and the first line of their summary.",
        inputSchema: {},
      },
      async () => {
        const names = new Map(db.listAgents().map((a) => [a.id, a.name]));
        const lines = knownProjects().map((t) => {
          const summary = db.getSummary(t.id)?.summary.split("\n")[0] ?? "";
          const owner = t.agentId === agentId ? "" : ` (project of ${names.get(t.agentId) ?? "another agent"})`;
          return `- ${t.kind === "general" ? "General" : t.title}${owner} [${t.status}, ${day(t.lastActivityAt)}] ${projectLink(t.id)}${summary ? ` — ${summary.slice(0, 160)}` : ""}`;
        });
        return text(lines.join("\n") || "No projects.");
      },
    );
    server.registerTool(
      "project_read",
      {
        description:
          "Reads a project (yours or one linked to you): its summary and messages. With a message link (e.g. a search hit) " +
          "it shows the messages around that message; otherwise the newest page first.",
        inputSchema: {
          project: z.string().describe("Project id or bustlebox:// link; a link with ?message= reads around that message."),
          page: z.number().int().min(1).optional().describe("Without a message link: 1 = newest 30 messages, 2 = the 30 before, …"),
        },
      },
      async ({ project, page }) => {
        const ref = parseProjectRef(project);
        const target = ref ? db.getProject(ref.projectId) : undefined;
        if (!target) return text("Project not found.");
        const summary = await this.deps.freshSummary(target.id);
        const names = new Map(db.listAgents().map((a) => [a.id, a.name]));
        const render = (list: ReturnType<typeof db.listMessages>, mark?: string) =>
          list
            .filter((m) => m.role !== "system")
            .map((m) => {
              const who = m.role === "user" ? "User" : (names.get(m.agentId ?? "") ?? "Agent");
              const content = m.parts.map((x) => (x.type === "text" ? x.text : "")).join("").trim();
              const pin = m.id === mark ? " ← linked message" : "";
              return `${who} (${new Date(m.createdAt).toISOString()}, ${projectLink(target.id, m.id)})${pin}:\n${content.slice(0, 3000)}`;
            })
            .join("\n\n");
        const head =
          `Project "${target.kind === "general" ? "General" : target.title}" ${projectLink(target.id)}\n` +
          (target.instructions ? `Instructions for this project from the user:\n${target.instructions}\n\n` : "") +
          (summary ? `Summary:\n${summary}\n\n` : "");
        const anchor = ref?.messageId ? db.getMessage(ref.messageId) : undefined;
        if (anchor && anchor.projectId === target.id) {
          // Around a search hit: a few messages before, the rest after (what was done next).
          const around = [...db.listMessagesBefore(target.id, anchor.createdAt, 8), ...db.listMessagesAfter(target.id, anchor.createdAt, 22)];
          return text(
            head +
              `Messages around ${day(anchor.createdAt)} (oldest first; read on with the link of the last message):\n${render(around, anchor.id) || "(none)"}`,
          );
        }
        const all = db.listMessages(target.id, 100_000).filter((m) => m.role !== "system");
        const size = 30;
        const p = page ?? 1;
        const slice = all.slice(Math.max(0, all.length - p * size), all.length - (p - 1) * size);
        const pages = Math.max(1, Math.ceil(all.length / size));
        return text(head + `Messages (page ${p} of ${pages}, oldest first):\n${render(slice) || "(none)"}`);
      },
    );
    server.registerTool(
      "react",
      {
        description:
          "Adds an emoji reaction (e.g. 👍, ✅, 👀) to a message in the current project: the user's latest message by default, " +
          "or the message of a bustlebox:// message link. Calling it again with the same emoji removes the reaction.",
        inputSchema: {
          emoji: z.string().min(1).max(16).describe("One emoji."),
          message: z.string().optional().describe("bustlebox:// link of the message; default: the user's latest message."),
        },
      },
      async ({ emoji, message }) => {
        const ref = message ? parseProjectRef(message) : null;
        const target = ref?.messageId
          ? db.getMessage(ref.messageId)
          : db.listMessages(projectId, 50).filter((m) => m.role === "user").at(-1);
        if (!target || target.projectId !== projectId) return text("Message not found in this project.");
        const has = target.reactions.some((r) => r.emoji === emoji && r.by === agentId);
        target.reactions = has
          ? target.reactions.filter((r) => !(r.emoji === emoji && r.by === agentId))
          : [...target.reactions, { emoji, by: agentId }];
        db.setReactions(target.id, target.reactions);
        bus.emit({ type: "message.upserted", message: target });
        return text(has ? `Removed ${emoji}.` : `Reacted with ${emoji}.`);
      },
    );
    server.registerTool(
      "projects_search",
      {
        description:
          "Full-text search over the messages of your projects and of projects you took part in. Returns date, project, snippet and " +
          "a message link; open a hit with project_read(link) to read what happened around it. All words must match, so try " +
          "few, distinctive words and other wordings if nothing is found.",
        inputSchema: { query: z.string().min(1).describe("Words to search for.") },
      },
      async ({ query }) => {
        const projects = new Map(knownProjects().map((t) => [t.id, t]));
        const hits = db.search(query, { projectIds: [...projects.keys()], limit: 20 });
        if (hits.length === 0) return text("No matches.");
        const title = (id: string) => {
          const t = projects.get(id);
          return t ? (t.kind === "general" ? "General" : t.title) : "?";
        };
        return text(hits.map((h) => `- ${day(h.createdAt)} · ${title(h.projectId)} · ${projectLink(h.projectId, h.messageId)}: ${h.snippet}`).join("\n"));
      },
    );
    this.routineTools(server, agentId, projectId, routineRunId);
    this.settingTools(server, agentId, projectId, routineRunId);
    this.agentTools(server, agentId, projectId);
    server.registerTool(
      "share_file",
      {
        description:
          "Shares a file you made (image, PDF, wireframe, HTML, CSV, …) with the user and the other agents: it is attached to " +
          "your answer, can be viewed in the browser and downloaded on every device, and agents you address get it on their " +
          "computer. Use it for files the user should see that are not text documents (images, PDFs, HTML), or when asked for a copy. " +
          "Text documents in your workspace (Markdown, text, CSV, JSON) need no sharing: name their path in backticks and the app " +
          "links them to the current version. " +
          "Only files in your working folder, your workspace or the temp folder, at most 50 MB.",
        inputSchema: { path: z.string().min(1).max(2000).describe("Absolute path, or relative to your working folder.") },
      },
      async ({ path }) => {
        try {
          const ref = await this.deps.shareFile(agentId, projectId, path, routineRunId);
          return text(`Shared "${ref.name}" (${Math.ceil(ref.size / 1024)} KB). It is attached to your answer.`);
        } catch (error) {
          return text(`Error: ${(error as Error).message}`);
        }
      },
    );
    if (!routineRunId) {
      server.registerTool(
        "post_to_chat",
        {
          description:
            "Only while working on a task from a voice call: puts a text the user should read or keep (a written text, a draft, " +
            "a list, a table, a longer answer) into the project's chat as your message, Markdown allowed; name files by their path " +
            "in backticks. The call itself stays in the call; files you create or change appear in the chat by themselves. " +
            "Afterwards just say briefly that it is in the chat instead of reading it out.",
          inputSchema: { text: z.string().min(1).max(50_000) },
        },
        async ({ text: content }) =>
          this.deps.postCallResult(projectId, agentId, content)
            ? text("Posted in the chat. Tell the user briefly that it is there.")
            : text("Error: this only works during a task from a voice call. Answer in your reply instead."),
      );
    }
    server.registerTool(
      "share_port",
      {
        description:
          "Makes a server you started on your computer (dev server, preview, local web app) reachable for the user on their " +
          "other devices (phone, laptop) and returns an https address inside the user's private Tailscale network. Call it " +
          "right after the server is up and give the user that address instead of localhost. If it reports that sharing is " +
          "not available, give the localhost address. With stop=true and the https port it ends a share.",
        inputSchema: {
          port: z.number().int().min(1).max(65535).describe("The local port the server listens on, or the https port of the share to stop."),
          stop: z.boolean().optional().describe("true = end the share on this https port."),
        },
      },
      async ({ port, stop }) => {
        try {
          if (stop) {
            await this.deps.sharePort(agentId, "stop", port);
            return text(`Stopped sharing on https port ${port}.`);
          }
          const share = (await this.deps.sharePort(agentId, "share", port))!;
          return text(
            `${share.existing ? "Already shared" : "Shared"}: ${share.url} (only reachable from the user's devices in their Tailscale network). ` +
              "If the page says the host is not allowed (Vite, Next.js), allow the host '.ts.net' in the dev server's config.",
          );
        } catch (error) {
          return text(`Sharing not available: ${(error as Error).message}. Give the user the localhost address instead.`);
        }
      },
    );
    return server;
  }

  /** Working with other agents (concept 3.6). */
  private agentTools(server: McpServer, agentId: string, projectId: string): void {
    const { db } = this.deps;
    const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
    server.registerTool(
      "list_agents",
      {
        description: "Lists the other agents you can address with @Name: runtime, computer, whether it is online, and what they do.",
        inputSchema: {},
      },
      async () => {
        const lines = db
          .listAgents()
          .filter((a) => a.id !== agentId)
          .map((a) => {
            const host = this.deps.hostState(a.hostId);
            const role = a.systemPrompt.replace(/\s+/g, " ").trim().slice(0, 160);
            return `- ${a.name} (${a.runtime}, on ${host.name}, ${host.online ? "online" : "offline"})${role ? ` — ${role}` : ""}`;
          });
        return text(lines.join("\n") || "There are no other agents.");
      },
    );
  }

  /**
   * Project instructions and the agent's own system prompt. Reading is always
   * allowed; changing only in a turn the user started directly (not in a
   * routine run, not on another agent's word). Every change shows a card with
   * before/after and an undo button.
   */
  private settingTools(server: McpServer, agentId: string, projectId: string, routineRunId: string | null): void {
    const { db } = this.deps;
    const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
    const byUser = () => !routineRunId && this.deps.turnByUser(projectId, agentId);
    const action = z
      .enum(["read", "append", "replace"])
      .describe("read = show the current text; append = add text at the end (default for additions); replace = the full new text.");
    const refused =
      "Not changed: this is only possible when the user asks for it directly in this conversation. " +
      "Suggest the change to the user instead; they can also edit it themselves.";
    const apply = (before: string | null, act: "append" | "replace", input: string): string | null => {
      const add = input.trim();
      if (act === "append") return before?.trim() ? `${before.trim()}\n\n${add}` : add || null;
      return add || null;
    };
    const change = (before: string | null, after: string | null): "added" | "changed" | "removed" =>
      !after ? "removed" : !before ? "added" : after.startsWith(before.trim()) ? "added" : "changed";
    const card = (target: "instructions" | "systemPrompt", targetId: string, before: string | null, after: string | null) =>
      this.deps.addAgentPart(projectId, agentId, {
        type: "setting",
        id: randomBytes(8).toString("hex"),
        target,
        targetId,
        change: change(before, after),
        before,
        after,
      });

    server.registerTool(
      "create_project",
      {
        description:
          "Creates a new project of yours, e.g. when the user says 'make a new project for this'. Only on the user's direct " +
          "request. Returns the project's link: name it in your answer so the user can open it, and pass it as `project` to " +
          "create_routine when a routine belongs to the new project. Your memory (memory_write) is shared by all your " +
          "projects, so knowledge for the new project goes there or into its instructions. If an active project with the " +
          "same title exists, nothing is created: tell the user and ask whether to work in the existing project or use " +
          "another title. Do not change the existing project or create routines in it until the user decides.",
        inputSchema: {
          title: z.string().trim().min(1).max(200).describe("Short title, e.g. 'Checkout-Redesign'."),
          instructions: z
            .string()
            .max(20_000)
            .optional()
            .describe("Optional project instructions (like a channel canvas): what the project is about, rules that apply only there."),
          folder: z
            .string()
            .max(1000)
            .optional()
            .describe("Optional absolute path of an existing folder on your computer that the user named (a repository, client files). Omit otherwise."),
          first_post: z
            .string()
            .max(20_000)
            .optional()
            .describe(
              "Optional first message you post in the new project, e.g. the current state and open points when work moves there. " +
                "It appears there in your name and is part of the project's history.",
            ),
        },
      },
      async ({ title, instructions, folder, first_post }) => {
        if (!byUser()) return text("Not created: " + refused.slice("Not changed: ".length));
        const existing = db
          .listProjects()
          .find((p) => p.agentId === agentId && p.kind === "project" && p.status === "active" && p.title.trim().toLowerCase() === title.trim().toLowerCase());
        if (existing) return text(
            `Not created: a project "${existing.title}" already exists (${projectLink(existing.id)}). Tell the user and ask ` +
              "whether to use the existing project or another title. Do not change the existing project or add routines to it " +
              "until the user answers.",
          );
        if (folder && !folder.startsWith("/")) return text("Not created: folder must be an absolute path.");
        const created = db.insertProject({ agentId, title: title.trim(), kind: "project", folder: folder?.trim() || null });
        const project = instructions?.trim() ? db.updateProject(created.id, { instructions: instructions.trim() }) : created;
        this.deps.projectCreated(project.id);
        const posted = first_post?.trim() ? this.deps.postMessage(project.id, agentId, first_post.trim()) : null;
        return text(
          `Created project "${project.title}": ${projectLink(project.id)}` +
            (project.instructions ? " (with instructions)" : "") +
            (project.folder ? `, folder ${project.folder}` : "") +
            (posted ? `, first post: ${projectLink(project.id, posted)}` : "") +
            ". Name the link in your answer.",
        );
      },
    );

    server.registerTool(
      "rename_project",
      {
        description:
          "Renames one of your projects (the current one by default), only on the user's direct request, e.g. 'rename this " +
          "project to …'. Links, files, routines and history stay as they are; only the title changes. The general project " +
          "cannot be renamed. If another active project of yours already has the new title, nothing changes: tell the user.",
        inputSchema: {
          title: z.string().trim().min(1).max(200).describe("The new title."),
          project: z.string().optional().describe("Project link or id; default: the current project."),
        },
      },
      async ({ title, project: ref }) => {
        if (!byUser()) return text(refused);
        const targetId = ref ? parseProjectRef(ref)?.projectId : projectId;
        const target = targetId ? db.getProject(targetId) : undefined;
        if (!target || target.agentId !== agentId) return text("Not changed: you can only rename your own projects.");
        if (target.kind === "general") return text("Not changed: the general project cannot be renamed.");
        const next = title.trim();
        if (next === target.title) return text(`No change: the project is already called "${next}".`);
        const clash = db
          .listProjects()
          .find((p) => p.id !== target.id && p.agentId === agentId && p.kind === "project" && p.status === "active" && p.title.trim().toLowerCase() === next.toLowerCase());
        if (clash) return text(`Not changed: a project "${clash.title}" already exists (${projectLink(clash.id)}). Tell the user.`);
        await this.deps.renameProject(target.id, next);
        return text(`Renamed "${target.title}" to "${next}" (${projectLink(target.id)}).`);
      },
    );

    server.registerTool(
      "project_instructions",
      {
        description:
          "The instructions of the current project (like a channel canvas): every agent in this project gets them. " +
          "Use it when the user asks to put something into the project instructions, e.g. 'add to the project instructions " +
          "that …' or 'note for this project: …'. Prefer append; use replace only when the user wants to rewrite or remove " +
          "something, then read first and keep everything else word for word. The user sees the change and can undo it. " +
          "Not for things you learn on your own or are asked to remember (use memory_write).",
        inputSchema: {
          action,
          text: z.string().max(20_000).optional().describe("append: the text to add; replace: the complete new instructions (empty removes them)."),
        },
      },
      async ({ action, text: input }) => {
        const project = db.getProject(projectId);
        if (!project) return text("Project not found.");
        if (action === "read") return text(project.instructions ?? "(This project has no instructions.)");
        if (!byUser()) return text(refused);
        if (action === "append" && !input?.trim()) return text("Nothing to add: text is empty.");
        const before = project.instructions;
        const after = apply(before, action, input ?? "");
        if ((after?.length ?? 0) > 20_000) return text("Not changed: the instructions would exceed 20,000 characters.");
        if (after === before) return text("No change: the instructions already read like that.");
        await this.deps.setInstructions(projectId, after);
        card("instructions", projectId, before, after);
        return text(after ? "Saved. All agents in this project get the new instructions with their next turn." : "Instructions removed.");
      },
    );

    server.registerTool(
      "system_prompt",
      {
        description:
          "Your own system prompt in Bustlebox (your standing instructions in every project). Use it when the user asks you " +
          "to change how you work in general, e.g. 'add to your system prompt that …'. For one project only, use " +
          "project_instructions instead. Prefer append; use replace only when the user wants to rewrite or remove " +
          "something, then read first and keep everything else word for word. The user sees the change and can undo it. " +
          "You can only change your own system prompt.",
        inputSchema: {
          action,
          text: z.string().max(50_000).optional().describe("append: the text to add; replace: the complete new system prompt."),
        },
      },
      async ({ action, text: input }) => {
        const agent = db.getAgent(agentId);
        if (!agent) return text("Agent not found.");
        if (action === "read") return text(agent.systemPrompt || "(Your system prompt is empty.)");
        if (!byUser()) return text(refused);
        if (action === "append" && !input?.trim()) return text("Nothing to add: text is empty.");
        const before = agent.systemPrompt || null;
        const after = apply(before, action, input ?? "");
        if ((after?.length ?? 0) > 50_000) return text("Not changed: the system prompt would exceed 50,000 characters.");
        if (after === before) return text("No change: your system prompt already reads like that.");
        await this.deps.setSystemPrompt(agentId, after ?? "");
        card("systemPrompt", agentId, before, after);
        return text("Saved. It applies from your next reply on (a fresh session starts after this turn).");
      },
    );
  }

  /** Routine tools (concept 3.14). */
  private routineTools(server: McpServer, agentId: string, projectId: string, routineRunId: string | null): void {
    const { db } = this.deps;
    const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
    const routines = () => this.deps.routines();
    const runRoutineId = routineRunId ? db.getRoutineRun(routineRunId)?.routineId : undefined;
    /**
     * Only a turn the user started directly may switch a routine on. Anything
     * else (another agent, a routine run, content the agent read) leaves it off
     * until the user turns it on.
     */
    const byUser = () => !routineRunId && this.deps.turnByUser(projectId, agentId);
    const own = (id: string): Routine | undefined => {
      const r = db.getRoutine(id);
      return r && r.agentId === agentId ? r : undefined;
    };
    const describe = (r: Routine) =>
      `- ${r.name} (id ${r.id}) [${r.enabled ? "on" : "off"}] ${routines().summary(r)}; reports: ${r.notify}; ` +
      `project ${projectLink(r.projectId)}${r.lastStatus ? `; last run: ${r.lastStatus}` : ""}\n  Task: ${r.prompt.replace(/\s+/g, " ").slice(0, 300)}`;
    const card = (r: Routine, event: "created" | "updated", heldBack: boolean) =>
      this.deps.addAgentPart(projectId, agentId, { type: "routine", event, routineId: r.id, name: r.name, ...(heldBack ? { heldBack } : {}) }, runRoutineId);
    const fail = (error: unknown) => text(`Error: ${(error as Error).message}`);
    const scheduleHelp =
      "Schedule: a 5-field cron expression in the user's time zone (Europe/Berlin), minute hour day-of-month month weekday, " +
      "e.g. '0 8 * * 1' = every Monday 08:00, '30 7 * * 1-5' = weekdays 07:30, '0 9 1 * *' = the 1st of every month 09:00; " +
      "or a single run as local date-time 'YYYY-MM-DDTHH:MM'.";
    const notify = z
      .enum(["always", "problems", "never"])
      .describe("When a run reports in the project: always (default), problems = only when something failed or needs the user, never.");

    server.registerTool(
      "list_routines",
      { description: "Lists your routines (recurring tasks) with schedule, status and last run.", inputSchema: {} },
      async () => {
        const list = routines().list(agentId);
        return text(list.length ? list.map(describe).join("\n") : "You have no routines.");
      },
    );
    server.registerTool(
      "create_routine",
      {
        description:
          "Creates a routine: a task you will do on a schedule, e.g. when the user asks 'every Monday at 8:00 check …'. " +
          "Each run starts a fresh session and reports in the project it belongs to (by default the current project). " +
          scheduleHelp,
        inputSchema: {
          name: z.string().min(1).max(80).describe("Short name, e.g. 'Wochenstart'."),
          prompt: z.string().min(1).max(8000).describe("The task you get on every run, self-contained."),
          schedule: z.string().min(1).max(100),
          notify: notify.optional(),
          project: z.string().optional().describe("Project link or id it belongs to; default: the current project."),
          model: z.string().max(100).optional().describe("Model for the runs; default: as in the project."),
          max_minutes: z.number().int().min(1).max(240).optional().describe("Time limit per run (default 30)."),
        },
      },
      async ({ name, prompt, schedule, notify, project, model, max_minutes }) => {
        try {
          const target = project ? parseProjectRef(project)?.projectId : projectId;
          const user = byUser();
          const r = routines().create(
            agentId,
            { projectId: target ?? projectId, name, prompt, schedule, notify, model: model ?? null, maxMinutes: max_minutes, enabled: user },
            { createdBy: agentId, createdFrom: projectLink(projectId) },
          );
          card(r, "created", !user);
          return text(
            `Created routine "${r.name}" (id ${r.id}): ${routines().summary(r)}.` +
              (user ? "" : " It is OFF until the user switches it on, because the request did not come directly from the user. Tell them."),
          );
        } catch (error) {
          return fail(error);
        }
      },
    );
    server.registerTool(
      "update_routine",
      {
        description: "Changes one of your routines (task, schedule, name, reporting, project, model, time limit). " + scheduleHelp,
        inputSchema: {
          id: z.string(),
          name: z.string().min(1).max(80).optional(),
          prompt: z.string().min(1).max(8000).optional(),
          schedule: z.string().min(1).max(100).optional(),
          notify: notify.optional(),
          project: z.string().optional(),
          model: z.string().max(100).nullable().optional(),
          max_minutes: z.number().int().min(1).max(240).optional(),
        },
      },
      async ({ id, name, prompt, schedule, notify, project, model, max_minutes }) => {
        const r = own(id);
        if (!r) return text("Routine not found.");
        try {
          const user = byUser();
          // A change not asked for by the user switches the routine off.
          const updated = routines().update(id, {
            ...(name ? { name } : {}),
            ...(prompt ? { prompt } : {}),
            ...(schedule ? { schedule } : {}),
            ...(notify ? { notify } : {}),
            ...(project ? { projectId: parseProjectRef(project)?.projectId ?? r.projectId } : {}),
            ...(model !== undefined ? { model } : {}),
            ...(max_minutes ? { maxMinutes: max_minutes } : {}),
            ...(user ? {} : { enabled: false }),
          });
          card(updated, "updated", !user && r.enabled);
          return text(`Updated "${updated.name}": ${routines().summary(updated)}.${user ? "" : " It is OFF until the user switches it on again."}`);
        } catch (error) {
          return fail(error);
        }
      },
    );
    server.registerTool(
      "set_routine_enabled",
      {
        description: "Switches one of your routines on or off.",
        inputSchema: { id: z.string(), enabled: z.boolean() },
      },
      async ({ id, enabled }) => {
        const r = own(id);
        if (!r) return text("Routine not found.");
        if (enabled && !byUser()) return text("Only the user can switch a routine on here. Ask them to do it in the routines tab.");
        const updated = routines().update(id, { enabled });
        card(updated, "updated", false);
        return text(`"${updated.name}" is now ${enabled ? "on" : "off"}.`);
      },
    );
    server.registerTool(
      "delete_routine",
      { description: "Deletes one of your routines.", inputSchema: { id: z.string() } },
      async ({ id }) => {
        const r = own(id);
        if (!r) return text("Routine not found.");
        if (!byUser()) return text("Only on the user's own request. Ask them first.");
        routines().delete(id);
        return text(`Deleted "${r.name}".`);
      },
    );
    server.registerTool(
      "run_routine",
      {
        description: "Runs one of your routines now, e.g. after the user agreed to make up a missed run.",
        inputSchema: { id: z.string() },
      },
      async ({ id }) => {
        const r = own(id);
        if (!r) return text("Routine not found.");
        if (!byUser()) return text("Only on the user's own request.");
        const result = routines().runNow(id, "catchup");
        return text(
          result === "started"
            ? `Started "${r.name}". Its result will appear in ${projectLink(r.projectId)}.`
            : result === "busy"
              ? "It is running right now."
              : "The computer this agent runs on is offline.",
        );
      },
    );
  }
}
