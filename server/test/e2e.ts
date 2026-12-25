// End-to-end test against a running server (real CLIs, real subscriptions).
// Usage: BUSTLEBOX_DATA_DIR=/tmp/bb-test BUSTLEBOX_PORT=47811 tsx test/e2e.ts [claude|codex]
import { readFileSync, existsSync, rmSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import type { Agent, Message, ServerEvent, Project } from "../src/protocol.ts";

const dataDir = process.env.BUSTLEBOX_DATA_DIR!;
const port = process.env.BUSTLEBOX_PORT ?? "47800";
const base = `http://127.0.0.1:${port}`;
const token = readFileSync(join(dataDir, "token"), "utf8").trim();
const runtime = (process.argv[2] ?? "claude") as "claude" | "codex" | "gemini";
/** Claude and Gemini ask for file writes through the app; Codex uses its sandbox escalation. */
const asksForWrites = runtime !== "codex";
const writeTool = runtime === "gemini" ? "write_file" : "Write";
const fixtures = resolve(import.meta.dirname, "../../fixtures");
const work = join("/tmp", `bb-e2e-${runtime}`);
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });

async function api<T>(method: string, path: string, body?: unknown, raw?: { data: Buffer; mime: string }): Promise<T> {
  const res = await fetch(base + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(raw ? { "content-type": raw.mime } : body ? { "content-type": "application/json" } : {}),
    },
    body: raw ? raw.data : body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
  return json as T;
}

const messages = new Map<string, Message>();
const activity: string[] = [];
const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events?token=${token}`);
await new Promise((r) => ws.once("open", r));
const listeners = new Set<(e: ServerEvent) => void>();
ws.on("message", (data) => {
  const event = JSON.parse(String(data)) as ServerEvent;
  if (event.type === "message.upserted") messages.set(event.message.id, event.message);
  if (event.type === "project.upserted") activity.push(event.project.activity);
  for (const l of listeners) l(event);
});
const waitFor = (pred: (e: ServerEvent) => boolean, ms = 240_000) =>
  new Promise<ServerEvent>((res, rej) => {
    const t = setTimeout(() => rej(new Error("timeout")), ms);
    const l = (e: ServerEvent) => {
      if (pred(e)) {
        clearTimeout(t);
        listeners.delete(l);
        res(e);
      }
    };
    listeners.add(l);
  });
/** Resolves when the project is idle again, with all agent output of that turn joined. */
const turnDone = async (projectId: string) => {
  const since = Date.now();
  await waitFor((e) => e.type === "project.upserted" && e.project.id === projectId && e.project.activity === "idle");
  const list = await api<Message[]>("GET", `/api/projects/${projectId}/messages`);
  const agentMessages = list.filter((m) => m.role === "agent" && m.createdAt >= since - 1000);
  const message = { ...agentMessages.at(-1)!, parts: agentMessages.flatMap((m) => m.parts) };
  return { type: "message.upserted", message } as Extract<ServerEvent, { type: "message.upserted" }>;
};
const text = (m: Message) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join("");

const results: Array<[string, boolean, string]> = [];
const check = (name: string, ok: boolean, note: string) => {
  results.push([name, ok, note]);
  console.log(`[${ok ? "PASS" : "FAIL"}] ${name}: ${note}`);
};

const agent = await api<Agent>("POST", "/api/agents", {
  name: runtime === "claude" ? "Testy" : runtime === "gemini" ? "Gemmy" : "Codey",
  systemPrompt: "End every answer with the word PINEAPPLE.",
  runtime,
  model: runtime === "claude" ? "sonnet" : null,
  responseStyle: "brief",
  // Claude: ask for every write (approval tests). Codex: its own config, like the terminal.
  permissionMode: asksForWrites ? "ask" : "auto",
});
const state = await api<{ projects: Project[] }>("GET", "/api/state");
const general = state.projects.find((t) => t.agentId === agent.id && t.kind === "general")!;
check("general project created", !!general, general?.id ?? "missing");
await api("PATCH", `/api/projects/${general.id}`, { folder: work });

// 1. Simple turn with streaming + system prompt.
let deltas = 0;
listeners.add((e) => e.type === "message.delta" && e.projectId === general.id && deltas++);
let done = turnDone(general.id);
await api("POST", `/api/projects/${general.id}/messages`, { text: "Say hello in one short sentence. Do not use tools." });
let reply = (await done) as Extract<ServerEvent, { type: "message.upserted" }>;
check("stream + system prompt", deltas > 0 && /PINEAPPLE/.test(text(reply.message)), `${deltas} deltas, "${text(reply.message).trim().slice(0, 100)}"`);

// 2. Approval: deny then allow.
const approvalSeen: string[] = [];
const approve = (decision: "allow" | "deny", anyProject = false) => (e: ServerEvent) => {
  if (e.type !== "message.upserted" || (!anyProject && e.message.projectId !== general.id)) return;
  for (const p of e.message.parts) {
    if (p.type === "approval" && p.status === "pending" && !approvalSeen.includes(p.id)) {
      approvalSeen.push(p.id);
      void api("POST", `/api/approvals/${encodeURIComponent(p.id)}`, { decision });
    }
  }
};
let approver = approve("deny");
listeners.add(approver);
done = turnDone(general.id);
const writeAsk =
  asksForWrites
    ? `Create the file denied.txt containing hi using the ${writeTool} tool (not the shell).`
    : "Create the file denied.txt containing hi by running the shell command `touch denied.txt` outside the sandbox (request escalated permissions).";
await api("POST", `/api/projects/${general.id}/messages`, { text: writeAsk });
await done;
listeners.delete(approver);
approver = approve("allow");
listeners.add(approver);
done = turnDone(general.id);
await api("POST", `/api/projects/${general.id}/messages`, {
  text: asksForWrites ? `Now create allowed.txt containing hi using the ${writeTool} tool.` : "Now create allowed.txt the same way (`touch allowed.txt`, escalated).",
});
await done;
listeners.delete(approver);
check(
  "approvals",
  approvalSeen.length >= 2 && !existsSync(join(work, "denied.txt")) && existsSync(join(work, "allowed.txt")),
  `${approvalSeen.length} approvals, denied file exists=${existsSync(join(work, "denied.txt"))}, allowed exists=${existsSync(join(work, "allowed.txt"))}`,
);

// 2b. "Always allow" (Claude): first write asks once, the next one does not.
if (asksForWrites) {
  let asked = 0;
  const always = (e: ServerEvent) => {
    if (e.type !== "message.upserted" || e.message.projectId !== general.id) return;
    for (const p of e.message.parts) {
      if (p.type === "approval" && p.status === "pending" && !approvalSeen.includes(p.id)) {
        approvalSeen.push(p.id);
        asked++;
        void api("POST", `/api/approvals/${encodeURIComponent(p.id)}`, { decision: "always" });
      }
    }
  };
  listeners.add(always);
  done = turnDone(general.id);
  await api("POST", `/api/projects/${general.id}/messages`, { text: `Create always1.txt containing hi using the ${writeTool} tool.` });
  await done;
  done = turnDone(general.id);
  await api("POST", `/api/projects/${general.id}/messages`, { text: `Create always2.txt containing hi using the ${writeTool} tool.` });
  await done;
  listeners.delete(always);
  const st = await api<{ agents: Agent[] }>("GET", "/api/state");
  const allowed = st.agents.find((a) => a.id === agent.id)!.allowedTools;
  check(
    "always allow",
    asked === 1 && allowed.includes(writeTool) && existsSync(join(work, "always2.txt")),
    `asked ${asked}x, allowedTools=${JSON.stringify(allowed)}, always2 exists=${existsSync(join(work, "always2.txt"))}`,
  );
}

// From here on, Gemini (mode "ask") gets every remaining approval allowed.
if (runtime === "gemini") listeners.add(approve("allow", true));

// 3. Image.
const png = readFileSync(join(fixtures, "test.png"));
const ref = await api<any>("POST", "/api/files?name=test.png", undefined, { data: png, mime: "image/png" });
done = turnDone(general.id);
await api("POST", `/api/projects/${general.id}/messages`, { text: "Which three colors are in this image? Answer in English, colors only.", attachments: [ref] });
reply = (await done) as any;
const t3 = text(reply.message).toLowerCase();
check("image", /red|rot/.test(t3) && /blue|blau/.test(t3) && /yellow|gelb/.test(t3), t3.trim().slice(0, 100));

// 4. Follow-up while working (steer) in a new project.
const project = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Steer test" });
done = turnDone(project.id);
await api("POST", `/api/projects/${project.id}/messages`, {
  text: "Run the shell command `sleep 8 && echo first-done` and then tell me its output in one line.",
});
await new Promise((r) => setTimeout(r, 5000));
const steerMsg = await api<Message>("POST", `/api/projects/${project.id}/messages`, { text: "Also end your answer with the word BANANA.", mode: "steer" });
reply = (await done) as any;
if (runtime === "gemini" && !/BANANA/.test(text(reply.message))) {
  // ACP cannot add input to a running prompt: the follow-up runs as the next turn,
  // which may already be part of the first idle wait or come right after it.
  reply = (await turnDone(project.id)) as any;
}
const after = messages.get(steerMsg.id);
check("steer", /BANANA/.test(text(reply.message)), `delivery=${after?.delivery}, parts=${JSON.stringify(reply.message.parts.map((p: any) => (p.type === "text" ? p.text : p.type + ":" + (p.summary ?? ""))))}`);

// 5. Stop.
done = turnDone(project.id);
await api("POST", `/api/projects/${project.id}/messages`, { text: "Run this shell command in the foreground: for i in $(seq 1 40); do echo $i; sleep 1; done. Then say done." });
await new Promise((r) => setTimeout(r, 6000));
await api("POST", `/api/projects/${project.id}/stop`);
reply = (await done) as any;
const stopped = reply.message.parts.some((p: any) => p.type === "error" && p.text === "interrupted");
check("stop", stopped, JSON.stringify(reply.message.parts.map((p: any) => p.type + (p.status ? ":" + p.status : ""))));

// 6. Message history persisted.
const history = await api<Message[]>("GET", `/api/projects/${general.id}/messages`);
check("history", history.length >= 8, `${history.length} messages in general`);

ws.close();
const failed = results.filter((r) => !r[1]);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
