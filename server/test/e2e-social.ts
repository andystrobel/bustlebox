// Reactions (both ways), quotes, deleting, mark unread, history pages.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import type { Agent, MemoryNote, Message, ServerEvent, Project } from "../src/protocol.ts";

const dataDir = process.env.BUSTLEBOX_DATA_DIR!;
const port = process.env.BUSTLEBOX_PORT ?? "47800";
const token = readFileSync(join(dataDir, "token"), "utf8").trim();
const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
  return json as T;
};
const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events?token=${token}`);
await new Promise((r) => ws.once("open", r));
const listeners = new Set<(e: ServerEvent) => void>();
ws.on("message", (d) => listeners.forEach((l) => l(JSON.parse(String(d)))));
const idle = (projectId: string) =>
  new Promise<void>((res) => {
    const l = (e: ServerEvent) => e.type === "project.upserted" && e.project.id === projectId && e.project.activity === "idle" && (listeners.delete(l), res());
    listeners.add(l);
  });
const lastText = async (projectId: string) => {
  const list = await api<Message[]>("GET", `/api/projects/${projectId}/messages`);
  const m = list.filter((x) => x.role === "agent").at(-1);
  return m ? m.parts.map((p) => (p.type === "text" ? p.text : "")).join("") : "";
};
const textOf = (m: Message) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
const results: Array<[string, boolean, string]> = [];
const check = (name: string, pass: boolean, detail = "") => results.push([name, pass, detail]);

const agent = await api<Agent>("POST", "/api/agents", { name: "Social", runtime: "claude", responseStyle: "brief", model: "haiku" });
const project = (await api<{ projects: Project[] }>("GET", "/api/state")).projects.find((t) => t.agentId === agent.id)!;
const list = () => api<Message[]>("GET", `/api/projects/${project.id}/messages`);

let done = idle(project.id);
await api("POST", `/api/projects/${project.id}/messages`, { text: "Antworte nur mit dem Wort: Zitronenfalter" });
await done;
const first = (await list()).filter((m) => m.role === "agent").at(-1)!;

// Quote
done = idle(project.id);
const quoted = await api<Message>("POST", `/api/projects/${project.id}/messages`, { text: "Welches Wort steht in der zitierten Nachricht? Nur das Wort.", quote: first.id });
await done;
check("quote stored", quoted.quote?.messageId === first.id && /Zitronenfalter/.test(quoted.quote.text), JSON.stringify(quoted.quote));
check("quote understood", /Zitronenfalter/i.test(await lastText(project.id)), await lastText(project.id));

// User reaction reaches the agent (reaction-only turn), NO_REPLY never stays visible
const last = (await list()).filter((m) => m.role === "agent").at(-1)!;
done = idle(project.id);
const reacted = await api<Message>("POST", `/api/messages/${last.id}/reactions`, { emoji: "🎉" });
check("reaction stored", reacted.reactions.some((r) => r.emoji === "🎉" && r.by === "user"));
await done;
check("no NO_REPLY message", !(await list()).some((m) => /NO_REPLY/.test(textOf(m))));
done = idle(project.id);
await api("POST", `/api/projects/${project.id}/messages`, { text: "Mit welchem Emoji habe ich gerade auf deine Nachricht reagiert? Nur das Emoji." });
await done;
check("agent saw reaction", /🎉/.test(await lastText(project.id)), await lastText(project.id));

// Agent reacts with the react tool
done = idle(project.id);
const ask = await api<Message>("POST", `/api/projects/${project.id}/messages`, { text: "Reagiere auf diese Nachricht mit ✅ (react-Werkzeug). Schreib danach nur: erledigt" });
await done;
const askNow = (await list()).find((m) => m.id === ask.id)!;
check("agent reacted", askNow.reactions.some((r) => r.emoji === "✅" && r.by === agent.id), JSON.stringify(askNow.reactions));

// Delete own message
await api("POST", `/api/messages/${ask.id}/delete`);
check("deleted", !(await list()).some((m) => m.id === ask.id));
let refused = false;
await api("POST", `/api/messages/${first.id}/delete`).catch(() => (refused = true));
check("agent message not deletable", refused);

// Mark unread
const updated = await api<Project>("POST", `/api/projects/${project.id}/unread`, { messageId: first.id });
check("unread", updated.lastAgentMessageAt > updated.lastReadAt, `${updated.lastReadAt} < ${updated.lastAgentMessageAt}`);

// Pages
const all = await list();
const newest = await api<Message[]>("GET", `/api/projects/${project.id}/messages?limit=2`);
const older = await api<Message[]>("GET", `/api/projects/${project.id}/messages?limit=2&before=${newest[0]!.createdAt}`);
const from = await api<Message[]>("GET", `/api/projects/${project.id}/messages?limit=1&from=${all[2]!.id}`);
check(
  "pages",
  newest.map((m) => m.id).join() === all.slice(-2).map((m) => m.id).join() &&
    older.map((m) => m.id).join() === all.slice(-4, -2).map((m) => m.id).join() &&
    from.map((m) => m.id).join() === all.slice(1).map((m) => m.id).join(),
  `${all.length} messages`,
);

// Unread divider: messages after the read marker
const since = await api<Message[]>("GET", `/api/projects/${project.id}/messages?since=${all[1]!.createdAt}`);
check("since", since.some((m) => m.id === all[2]!.id) && since.at(-1)!.id === all.at(-1)!.id, `${since.length} messages`);

// Model per project: remembered and used for the next turn
const withModel = await api<Project>("PATCH", `/api/projects/${project.id}`, { model: "sonnet" });
const state = await api<{ projects: Project[] }>("GET", "/api/state");
check("project model saved", withModel.model === "sonnet" && state.projects.find((t) => t.id === project.id)?.model === "sonnet");
const modelDone = idle(project.id);
await api("POST", `/api/projects/${project.id}/messages`, { text: "Antworte nur mit: ok" });
await modelDone;
const lastAgent = (await list()).filter((m) => m.role === "agent").at(-1);
check("project model used", /sonnet/i.test(lastAgent?.model ?? ""), lastAgent?.model ?? "none");
const reset = await api<Project>("PATCH", `/api/projects/${project.id}`, { model: null });
check("project model reset", reset.model === null);

let ok = true;
for (const [name, pass, detail] of results) {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail.slice(0, 120)}` : ""}`);
}
ws.close();
process.exit(ok ? 0 : 1);
