// The session limit per computer counts open sessions, and sessions stay open
// after a turn. A new request must not wait forever behind idle sessions: the
// longest-idle one is parked and later resumes its conversation.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Agent, Message, Project } from "../src/protocol.ts";

const serverDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.BUSTLEBOX_PORT ?? 47872);
const dataDir = mkdtempSync(join(tmpdir(), "bb-slots-"));
let ok = true;
const check = (name: string, pass: boolean, detail: string) => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}: ${detail}`);
};
const start = () =>
  new Promise<ChildProcess>((resolve, reject) => {
    const child = spawn(join(serverDir, "node_modules/.bin/tsx"), ["src/main.ts"], {
      cwd: serverDir,
      env: { ...process.env, BUSTLEBOX_DATA_DIR: dataDir, BUSTLEBOX_PORT: String(port), BUSTLEBOX_MAX_SESSIONS: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    const timer = setTimeout(() => reject(new Error(out)), 90_000);
    child.stdout!.on("data", (d) => {
      out += d;
      if (/runtimes:/.test(out)) {
        clearTimeout(timer);
        resolve(child);
      }
    });
  });
const stop = (child: ChildProcess) => new Promise<void>((r) => (child.once("exit", () => r()), child.kill("SIGTERM")));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const server = await start();
const token = readFileSync(join(dataDir, "token"), "utf8").trim();
const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
  return json as T;
};
const textOf = (m: Message) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
/** Sends a message and waits for the agent's finished answer to it. */
const ask = async (projectId: string, text: string): Promise<string | null> => {
  const sent = await api<Message>("POST", `/api/projects/${projectId}/messages`, { text });
  for (let i = 0; i < 60; i++) {
    await sleep(2000);
    const list = await api<Message[]>("GET", `/api/projects/${projectId}/messages`);
    const request = list.find((m) => m.id === sent.id);
    const answer = list.filter((m) => m.role === "agent" && !m.streaming && m.createdAt >= sent.createdAt).at(-1);
    if (request?.delivery === "answered" && answer) return textOf(answer);
  }
  return null;
};
try {
  const projectOf = async (name: string) => {
    const agent = await api<Agent>("POST", "/api/agents", { name, runtime: "claude", model: "haiku", responseStyle: "brief", permissionMode: "bypass" });
    return (await api<{ projects: Project[] }>("GET", "/api/state")).projects.find((t) => t.agentId === agent.id)!;
  };
  const first = await projectOf("Slotty");
  const second = await projectOf("Waity");
  const a1 = await ask(first.id, "Merke dir das Codewort KIWI. Antworte nur mit OK.");
  check("slots: first project answered", a1 !== null, String(a1));
  // Only one slot: the first project's session is idle but open. Before the fix this waited forever.
  const b1 = await ask(second.id, "Antworte nur mit dem Wort BANANE.");
  check("slots: second project gets the slot", !!b1 && /BANANE/i.test(b1), String(b1));
  // The parked session resumes: the agent still knows the earlier conversation.
  const a2 = await ask(first.id, "Wie lautete das Codewort von vorhin? Antworte nur mit dem Wort.");
  check("slots: parked session resumes", !!a2 && /KIWI/i.test(a2), String(a2));
} catch (error) {
  console.error(error);
  ok = false;
} finally {
  await stop(server);
  rmSync(dataDir, { recursive: true, force: true });
}
process.exit(ok ? 0 : 1);
