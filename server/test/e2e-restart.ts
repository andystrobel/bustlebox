// A restart (e.g. an update) cuts off a running answer: afterwards the request
// goes to the agent again and gets answered; the cut-off answer says why.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Agent, Message, Project } from "../src/protocol.ts";

const serverDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.BUSTLEBOX_PORT ?? 47871);
const dataDir = mkdtempSync(join(tmpdir(), "bb-restart-"));
let ok = true;
const check = (name: string, pass: boolean, detail: string) => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}: ${detail}`);
};
const start = () =>
  new Promise<ChildProcess>((resolve, reject) => {
    const child = spawn(join(serverDir, "node_modules/.bin/tsx"), ["src/main.ts"], {
      cwd: serverDir,
      env: { ...process.env, BUSTLEBOX_DATA_DIR: dataDir, BUSTLEBOX_PORT: String(port) },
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

let server = await start();
const token = readFileSync(join(dataDir, "token"), "utf8").trim();
const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
  return json as T;
};
try {
  const agent = await api<Agent>("POST", "/api/agents", { name: "Resty", runtime: "claude", model: "haiku", responseStyle: "brief", permissionMode: "bypass" });
  const project = (await api<{ projects: Project[] }>("GET", "/api/state")).projects.find((t) => t.agentId === agent.id)!;
  const sent = await api<Message>("POST", `/api/projects/${project.id}/messages`, {
    text: "Führe mit dem Bash-Werkzeug `sleep 25` aus und antworte danach nur mit dem Wort ZURÜCK.",
  });
  // Wait until the agent is working, then restart in the middle of it.
  for (let i = 0; i < 60; i++) {
    const t = (await api<{ projects: Project[] }>("GET", "/api/state")).projects.find((x) => x.id === project.id)!;
    if (t.activity === "working" && (await api<Message[]>("GET", `/api/projects/${project.id}/messages`)).some((m) => m.parts.some((p) => p.type === "tool"))) break;
    await sleep(1000);
  }
  await stop(server);
  server = await start();
  let answer: Message | undefined;
  for (let i = 0; i < 120 && !answer; i++) {
    await sleep(2000);
    const list = await api<Message[]>("GET", `/api/projects/${project.id}/messages`);
    answer = list.find((m) => m.role === "agent" && !m.streaming && /ZURÜCK/.test(m.parts.map((p) => (p.type === "text" ? p.text : "")).join("")));
  }
  const list = await api<Message[]>("GET", `/api/projects/${project.id}/messages`);
  const cut = list.some((m) => m.role === "agent" && m.parts.some((p) => p.type === "error" && p.text === "restarted"));
  const request = list.find((m) => m.id === sent.id);
  check("restart: cut-off answer marked", cut, String(cut));
  check("restart: request answered afterwards", !!answer && request?.delivery === "answered", `answer=${!!answer} delivery=${request?.delivery}`);
} catch (error) {
  console.error(error);
  ok = false;
} finally {
  await stop(server);
  rmSync(dataDir, { recursive: true, force: true });
}
process.exit(ok ? 0 : 1);
