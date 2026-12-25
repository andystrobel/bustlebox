// share_port with real CLIs: the agent shares a running dev server over Tailscale and
// gives the user the https address instead of localhost. Needs Tailscale with HTTPS certificates.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stopSharingPort } from "../src/port-share.ts";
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
  const agent = await api<Agent>("POST", "/api/agents", { name: `Share-${runtime}`, runtime, model, responseStyle: "brief", permissionMode: "bypass" });
  const project = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Preview" });
  // A dev server on ::1 only, like Vite on macOS.
  const marker = `bb-share-${runtime}-${Date.now()}`;
  const server = createServer((_q, r) => r.end(marker)).listen(0, "::1");
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as { port: number }).port;
  const reply = await ask(project.id, `I already started a dev server on port ${port}. Make it reachable so I can open it on my phone and tell me the address.`);
  const url = reply.match(/https:\/\/[\w.-]+\.ts\.net:(\d+)/);
  check(`${runtime}: https address instead of localhost`, !!url, reply.slice(0, 200));
  if (url) {
    const body = await fetch(url[0]).then((r) => r.text()).catch((e) => String(e));
    check(`${runtime}: address serves the dev server`, body === marker, body.slice(0, 80));
    await stopSharingPort(Number(url[1])).catch(() => undefined);
  }
  server.close();
  await api("DELETE", `/api/agents/${agent.id}`);
}
ws.close();
process.exit(ok ? 0 : 1);
