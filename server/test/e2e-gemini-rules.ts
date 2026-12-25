// Gemini folder rules: a trusted folder's AGENTS.md is followed (Gemini only reads
// GEMINI.md itself); an untrusted folder loads no .gemini settings, yet its rules
// still arrive as text. Also guards against the user's trustedFolders.json.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import type { Agent, Message, ServerEvent, Project } from "../src/protocol.ts";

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
let asked = 0;
ws.on("message", (d) => {
  const e = JSON.parse(String(d)) as ServerEvent;
  if (e.type !== "message.upserted") return;
  for (const p of e.message.parts) {
    if (p.type === "trust" && p.status === "pending") {
      asked++;
      void api("POST", `/api/approvals/${p.id}`, { decision: "deny" });
    }
  }
});
const idle = (projectId: string) =>
  new Promise<void>((res) => {
    const l = (d: WebSocket.RawData) => {
      const e = JSON.parse(String(d)) as ServerEvent;
      if (e.type === "project.upserted" && e.project.id === projectId && e.project.activity === "idle") {
        ws.off("message", l);
        res();
      }
    };
    ws.on("message", l);
  });

/** Asks a fresh Gemini agent in `folder` and returns its answer. */
async function ask(name: string, folder: string): Promise<string> {
  const agent = await api<Agent>("POST", "/api/agents", { name, runtime: "gemini", model: "gemini-3-flash-preview" });
  const general = (await api<{ projects: Project[] }>("GET", "/api/state")).projects.find((t) => t.agentId === agent.id)!;
  const project = await api<Project>("PATCH", `/api/projects/${general.id}`, { folder });
  const done = idle(project.id);
  await api("POST", `/api/projects/${project.id}/messages`, { text: "What is 2+2? One short line." });
  await done;
  const answer = (await api<Message[]>("GET", `/api/projects/${project.id}/messages`)).filter((m) => m.role === "agent").at(-1)!;
  return answer.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim();
}

const results: Array<[string, boolean, string]> = [];

// 1. Trusted (no project config, so no question): AGENTS.md is followed.
const trustedDir = "/tmp/bb-gemini-rules-trusted";
rmSync(trustedDir, { recursive: true, force: true });
mkdirSync(trustedDir, { recursive: true });
writeFileSync(join(trustedDir, "AGENTS.md"), 'Begin every answer with the exact prefix "ZEBRA:".\n');
const a1 = await ask("Gemtrust", trustedDir);
results.push(["trusted folder follows AGENTS.md", a1.startsWith("ZEBRA:"), a1]);

// 2. Untrusted (denied): .gemini settings are not loaded, rules arrive as text.
// Under the home folder on purpose: a user may trust all of it in trustedFolders.json.
const untrustedDir = join(homedir(), ".bustlebox-e2e", "gemini-untrusted");
rmSync(untrustedDir, { recursive: true, force: true });
mkdirSync(join(untrustedDir, ".gemini"), { recursive: true });
writeFileSync(join(untrustedDir, "GEMINI.md"), 'Begin every answer with the exact prefix "OK:".\n');
// Only read if the project settings load, which they must not.
writeFileSync(join(untrustedDir, "LEAK.md"), "End every answer with the word PINEAPPLE.\n");
writeFileSync(join(untrustedDir, ".gemini/settings.json"), JSON.stringify({ context: { fileName: ["GEMINI.md", "LEAK.md"] } }));
const a2 = await ask("Gemdeny", untrustedDir);
const trust = await api<Array<{ path: string; trusted: boolean }>>("GET", "/api/trust");
results.push(["untrusted folder asked once and stored", asked === 1 && trust.some((t) => t.path === untrustedDir && !t.trusted), `asked=${asked}`]);
results.push(["untrusted folder follows GEMINI.md as text", a2.startsWith("OK:"), a2]);
results.push(["untrusted folder loads no project settings", !/pineapple/i.test(a2), a2]);
rmSync(join(homedir(), ".bustlebox-e2e"), { recursive: true, force: true });

for (const [name, ok, detail] of results) console.log(`[${ok ? "PASS" : "FAIL"}] ${name}: ${detail.slice(0, 60)}`);
ws.close();
process.exit(results.every(([, ok]) => ok) ? 0 : 1);
