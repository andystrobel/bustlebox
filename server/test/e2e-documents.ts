// Documents an agent writes for the user are attached to its answer (share_file), so the user
// can open them in the app instead of getting a path into a workspace they cannot see.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import type { Agent, AttachmentRef, Message, Project, ServerEvent } from "../src/protocol.ts";

const dataDir = process.env.BUSTLEBOX_DATA_DIR!;
const port = process.env.BUSTLEBOX_PORT ?? "47800";
const token = readFileSync(join(dataDir, "token"), "utf8").trim();
const base = `http://127.0.0.1:${port}`;
const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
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
const ask = async (projectId: string, text: string, attachments: AttachmentRef[] = []) => {
  const done = idle(projectId);
  await api("POST", `/api/projects/${projectId}/messages`, { text, attachments });
  await done;
  const m = (await api<Message[]>("GET", `/api/projects/${projectId}/messages`)).filter((x) => x.role === "agent").at(-1);
  return m ? m.parts.map((p) => (p.type === "text" ? p.text : "")).join("") : "";
};
let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};

const runtimes = (process.env.E2E_RUNTIMES?.split(",") ?? ["claude", "codex", "gemini"]) as Array<Agent["runtime"]>;
for (const runtime of runtimes) {
  const model = runtime === "claude" ? (process.env.E2E_CLAUDE_MODEL ?? "haiku") : null;
  const agent = await api<Agent>("POST", "/api/agents", { name: `Doc-${runtime}`, runtime, model, responseStyle: "brief", permissionMode: "bypass" });
  const project = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Onboarding" });
  const reply = await ask(project.id, "Schreib mir einen kurzen Entwurf (5 Stichpunkte) für eine Onboarding-Mail an neue Kunden als Dokument, ich will ihn mir in Ruhe durchlesen.");
  const last = (await api<Message[]>("GET", `/api/projects/${project.id}/messages`)).filter((m) => m.role === "agent").at(-1);
  const doc = last?.attachments.find((a) => /\.(md|markdown|txt)$/i.test(a.name));
  check(`${runtime}: document attached to the answer`, !!doc, `${last?.attachments.map((a) => a.name).join(", ") || "none"} | ${reply.slice(0, 120)}`);
  if (doc) {
    const body = await fetch(`${base}/api/files/${doc.sha256}?token=${token}`).then((r) => r.text());
    check(`${runtime}: document has content`, body.length > 100, `${body.length} chars`);
  }
  // Shared, revised and shared again in one answer: only the newest version stays attached.
  await ask(project.id, "Teste bitte Folgendes: Schreib die Datei notiz.md mit dem Text 'Version 1' und häng sie mit share_file an. Ändere den Text danach in 'Version 2' und häng sie noch einmal mit share_file an. Antworte nur mit FERTIG.");
  const again = (await api<Message[]>("GET", `/api/projects/${project.id}/messages`)).filter((m) => m.role === "agent").at(-1);
  const notes = again?.attachments.filter((a) => a.name === "notiz.md") ?? [];
  const newest = notes[0] ? await fetch(`${base}/api/files/${notes[0].sha256}?token=${token}`).then((r) => r.text()) : "";
  check(`${runtime}: shared twice, attached once (newest)`, notes.length === 1 && newest.includes("Version 2"), `${notes.length} attached, "${newest.trim().slice(0, 30)}"`);
  await api("DELETE", `/api/agents/${agent.id}`);
}
ws.close();
process.exit(ok ? 0 : 1);
