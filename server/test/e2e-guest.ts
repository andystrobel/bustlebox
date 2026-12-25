// Guest answers (@Name), missed-message context, unavailable model handling.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import type { Agent, Message, ServerEvent, ServerInfo, Project } from "../src/protocol.ts";

const dataDir = process.env.BUSTLEBOX_DATA_DIR!;
const port = process.env.BUSTLEBOX_PORT ?? "47800";
const token = readFileSync(join(dataDir, "token"), "utf8").trim();
const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
  return json as T;
};
const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events?token=${token}`);
await new Promise((r) => ws.once("open", r));
const listeners = new Set<(e: ServerEvent) => void>();
ws.on("message", (d) => listeners.forEach((l) => l(JSON.parse(String(d)))));
const waitFor = (pred: (e: ServerEvent) => boolean, ms = 240_000) =>
  new Promise<ServerEvent>((res, rej) => {
    const t = setTimeout(() => rej(new Error("timeout")), ms);
    const l = (e: ServerEvent) => pred(e) && (clearTimeout(t), listeners.delete(l), res(e));
    listeners.add(l);
  });
const idle = (projectId: string) =>
  waitFor((e) => e.type === "project.upserted" && e.project.id === projectId && e.project.activity === "idle");
const text = (m: Message) => m.parts.map((p) => (p.type === "text" ? p.text : p.type === "error" ? `[error ${p.text}]` : "")).join("");
const results: boolean[] = [];
const check = (name: string, ok: boolean, note: string) => {
  results.push(ok);
  console.log(`[${ok ? "PASS" : "FAIL"}] ${name}: ${note}`);
};

const owner = await api<Agent>("POST", "/api/agents", { name: "Ownie", runtime: "claude", model: "haiku", responseStyle: "brief" });
const guest = await api<Agent>("POST", "/api/agents", { name: "Guesty", runtime: "codex", responseStyle: "brief" });
const dup = await api("POST", "/api/agents", { name: "guesty", runtime: "claude" }).then(() => "created", (e) => String(e));
check("unique names", dup.includes("409"), dup.slice(0, 80));
const state = await api<{ projects: Project[] }>("GET", "/api/state");
const project = state.projects.find((t) => t.agentId === owner.id)!;

// 1. Owner answers a plain message.
let done = idle(project.id);
await api("POST", `/api/projects/${project.id}/messages`, { text: "Merke dir die Zahl 4711. Antworte nur mit: notiert." });
await done;
// 2. Guest is addressed: only the guest answers, and it sees what it missed.
let sawGuestActivity = false;
listeners.add((e) => e.type === "project.upserted" && e.project.id === project.id && e.project.agentActivity[guest.id] && (sawGuestActivity = true));
done = idle(project.id);
const asked = await api<Message>("POST", `/api/projects/${project.id}/messages`, {
  text: "@Guesty welche Zahl hat sich Ownie gerade gemerkt? Antworte nur mit der Zahl. Keine Befehle ausführen.",
});
await done;
let list = await api<Message[]>("GET", `/api/projects/${project.id}/messages`);
const after = list.filter((m) => m.createdAt > asked.createdAt && m.role === "agent");
check("mention parsed", list.find((m) => m.id === asked.id)?.mentions.join() === guest.id, JSON.stringify(list.find((m) => m.id === asked.id)?.mentions));
check("only guest answered", after.length === 1 && after[0]!.agentId === guest.id, after.map((m) => m.agentId === guest.id ? "guest" : "owner").join(","));
check("guest saw context", after.some((m) => text(m).includes("4711")), after.map(text).join(" | ").slice(0, 120));
check("guest activity reported", sawGuestActivity, String(sawGuestActivity));
// 3. Owner again sees the guest's answer as missed context.
done = idle(project.id);
const ask2 = await api<Message>("POST", `/api/projects/${project.id}/messages`, { text: "Was hat Guesty gerade geantwortet? Nur die Antwort wiederholen." });
await done;
list = await api<Message[]>("GET", `/api/projects/${project.id}/messages`);
const ownerReply = list.filter((m) => m.createdAt > ask2.createdAt && m.role === "agent");
check("owner saw guest reply", ownerReply.some((m) => m.agentId === owner.id && text(m).includes("4711")), ownerReply.map(text).join(" | ").slice(0, 120));

// 4. Unavailable model: rejected model is reported and removed from the list.
const gproject = (await api<{ projects: Project[] }>("GET", "/api/state")).projects.find((t) => t.agentId === guest.id)!;
const before = (await api<{ server: ServerInfo }>("GET", "/api/state")).server.runtimes.find((r) => r.kind === "codex")!.models.map((m) => m.id);
done = idle(gproject.id);
await api("POST", `/api/projects/${gproject.id}/messages`, { text: "Sag hallo.", model: "gpt-6-bogus" });
await done;
list = await api<Message[]>("GET", `/api/projects/${gproject.id}/messages`);
const errorText = list.flatMap((m) => m.parts).find((p) => p.type === "error");
const afterModels = (await api<{ server: ServerInfo }>("GET", "/api/state")).server.runtimes.find((r) => r.kind === "codex")!.models.map((m) => m.id);
check(
  "unavailable model",
  !!errorText && errorText.type === "error" && errorText.text === "model_unavailable:gpt-6-bogus",
  `error=${errorText && errorText.type === "error" ? errorText.text : "none"}, listed before=${before.includes("gpt-6.1-sol")}, after=${afterModels.includes("gpt-6.1-sol")}`,
);
// 5. Agent-to-agent: the owner asks the guest itself and reports back.
done = (async () => {
  // Wait until the whole exchange is over (both agents idle, owner answered after guest).
  for (;;) {
    await idle(project.id);
    await new Promise((r) => setTimeout(r, 3000));
    const st = await api<{ projects: Project[] }>("GET", "/api/state");
    if (st.projects.find((t) => t.id === project.id)!.activity === "idle") return;
  }
})() as never;
const ask3 = await api<Message>("POST", `/api/projects/${project.id}/messages`, {
  text: "Frag Guesty, was 7 mal 6 ist (Guesty soll keine Befehle ausführen), und sag mir dann Guestys Ergebnis.",
});
await done;
list = await api<Message[]>("GET", `/api/projects/${project.id}/messages`);
const exchange = list.filter((m) => m.createdAt > ask3.createdAt && m.role === "agent");
const who = exchange.map((m) => (m.agentId === guest.id ? "Guesty" : "Ownie"));
check(
  "agent to agent",
  who[0] === "Ownie" && exchange[0]!.mentions.includes(guest.id) && who.includes("Guesty") && who.at(-1) === "Ownie" && text(exchange.at(-1)!).includes("42"),
  exchange.map((m, i) => `${who[i]}: ${text(m).slice(0, 70)}`).join(" | "),
);
ws.close();
console.log(`${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
