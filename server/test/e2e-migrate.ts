// Moving to a hub (concept 3.11): a stand-alone Bustlebox (old MacBook) pushes
// its data to a hub, then runs as a host of that hub with the same agents.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import type { Agent, Message, ServerEvent, ServerInfo, Project } from "../src/protocol.ts";

const here = dirname(fileURLToPath(import.meta.url));
const serverDir = join(here, "..");
const fixtures = join(serverDir, "..", "fixtures");
const oldPort = 47931;
const hubPort = 47932;
const oldDir = mkdtempSync(join(tmpdir(), "bb-old-"));
const hubDir = mkdtempSync(join(tmpdir(), "bb-hub-"));
const results: Array<[string, boolean, string]> = [];
const check = (name: string, ok: boolean, detail: string) => {
  results.push([name, ok, detail]);
  console.log(`[${ok ? "PASS" : "FAIL"}] ${name}: ${detail.slice(0, 140)}`);
};
const children: ChildProcess[] = [];
function start(env: Record<string, string>, log: string, ready: RegExp): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(join(serverDir, "node_modules/.bin/tsx"), ["src/main.ts"], { cwd: serverDir, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let out = "";
    const timer = setTimeout(() => reject(new Error(`${log} not ready:\n${out}`)), 90_000);
    const onData = (d: Buffer) => {
      out += d;
      writeFileSync(join(hubDir, `${log}.log`), out);
      if (ready.test(out)) {
        clearTimeout(timer);
        resolve(child);
      }
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", onData);
  });
}
const stop = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
  });
const client = (port: number, token: string) =>
  async <T>(method: string, path: string, body?: unknown, raw?: { data: Buffer; mime: string }): Promise<T> => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(raw ? { "content-type": raw.mime } : body ? { "content-type": "application/json" } : {}) },
      body: raw ? raw.data : body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
    return json as T;
  };

async function main(): Promise<void> {
  // --- the old stand-alone machine with an agent, a conversation and an image
  const old = await start({ BUSTLEBOX_DATA_DIR: oldDir, BUSTLEBOX_PORT: String(oldPort), BUSTLEBOX_HOST_NAME: "Oldbook" }, "old", /runtimes:/);
  const oldApi = client(oldPort, readFileSync(join(oldDir, "token"), "utf8").trim());
  const oldInfo = (await oldApi<{ server: ServerInfo }>("GET", "/api/state")).server;
  const png = readFileSync(join(fixtures, "test.png"));
  const ref = await oldApi<any>("POST", "/api/files?name=test.png", undefined, { data: png, mime: "image/png" });
  const agent = await oldApi<Agent>("POST", "/api/agents", { name: "Movy", runtime: "claude", model: "haiku", avatar: ref.sha256 });
  const general = (await oldApi<{ projects: Project[] }>("GET", "/api/state")).projects.find((t) => t.agentId === agent.id)!;
  const ws = new WebSocket(`ws://127.0.0.1:${oldPort}/api/events?token=${readFileSync(join(oldDir, "token"), "utf8").trim()}`);
  await new Promise((r) => ws.once("open", r));
  const idle = new Promise<void>((res) =>
    ws.on("message", (d) => {
      const e = JSON.parse(String(d)) as ServerEvent;
      if (e.type === "project.upserted" && e.project.id === general.id && e.project.activity === "idle") res();
    }),
  );
  await oldApi("POST", `/api/projects/${general.id}/messages`, { text: "Remember the word QUOKKA42. Reply with OK only." });
  await idle;
  ws.close();
  // An agent of the same name already on the hub must not clash.
  // --- the hub
  await start({ BUSTLEBOX_DATA_DIR: hubDir, BUSTLEBOX_PORT: String(hubPort), BUSTLEBOX_HOST_NAME: "Minihub" }, "hub", /runtimes:/);
  const hubApi = client(hubPort, readFileSync(join(hubDir, "token"), "utf8").trim());
  await hubApi("POST", "/api/agents", { name: "Movy", runtime: "claude" });
  const { code } = await hubApi<{ code: string }>("POST", "/api/pairing/code", {});
  const claimed = await (await fetch(`http://127.0.0.1:${hubPort}/api/pairing/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, name: "Oldbook", hostId: oldInfo.localHostId }) })).json() as { token: string };

  // --- push
  const pushed = await oldApi<{ agents: number; messages: number; renamed: Array<{ from: string; to: string }> }>("POST", "/api/migrate/push", {
    hubUrl: `http://127.0.0.1:${hubPort}`,
    token: claimed.token,
    hostId: oldInfo.localHostId,
    hostName: "Oldbook",
  });
  check("push", pushed.agents === 1 && pushed.messages >= 2 && pushed.renamed[0]?.to === "Movy 2", JSON.stringify(pushed));
  const state = await hubApi<{ agents: Agent[]; projects: Project[]; server: ServerInfo }>("GET", "/api/state");
  const moved = state.agents.find((a) => a.id === agent.id);
  check("agent belongs to the old machine", moved?.hostId === oldInfo.localHostId && state.server.hosts.some((h) => h.id === oldInfo.localHostId && h.name === "Oldbook" && !h.online), `${moved?.hostId} ${JSON.stringify(state.server.hosts.map((h) => [h.name, h.online]))}`);
  const file = await fetch(`http://127.0.0.1:${hubPort}/api/files/${ref.sha256}?token=${readFileSync(join(hubDir, "token"), "utf8").trim()}`);
  check("files moved", file.ok && Buffer.from(await file.arrayBuffer()).equals(png), `HTTP ${file.status}`);
  const hits = await hubApi<any[]>("GET", "/api/search?q=QUOKKA42");
  check("search finds moved messages", hits.length >= 1, `${hits.length} hits`);

  // --- the old machine becomes a host and its agent answers through the hub
  await stop(old);
  await start(
    { BUSTLEBOX_MODE: "host", BUSTLEBOX_DATA_DIR: oldDir, BUSTLEBOX_HUB_URL: `http://127.0.0.1:${hubPort}`, BUSTLEBOX_DEVICE_TOKEN: claimed.token, BUSTLEBOX_HOST_NAME: "Oldbook" },
    "host",
    /connected to hub/,
  );
  const hubWs = new WebSocket(`ws://127.0.0.1:${hubPort}/api/events?token=${readFileSync(join(hubDir, "token"), "utf8").trim()}`);
  await new Promise((r) => hubWs.once("open", r));
  const done = new Promise<void>((res) =>
    hubWs.on("message", (d) => {
      const e = JSON.parse(String(d)) as ServerEvent;
      if (e.type === "project.upserted" && e.project.id === general.id && e.project.activity === "idle") res();
    }),
  );
  await hubApi("POST", `/api/projects/${general.id}/messages`, { text: "Which word did I ask you to remember? Only the word." });
  await done;
  hubWs.close();
  const last = (await hubApi<Message[]>("GET", `/api/projects/${general.id}/messages`)).filter((m) => m.role === "agent").at(-1)!;
  const text = last.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
  check("moved agent answers via its host and remembers", /QUOKKA42/.test(text), text.trim().slice(0, 60));
}

try {
  await main();
} catch (error) {
  check("run", false, String((error as Error).stack ?? error));
} finally {
  for (const child of children) await stop(child);
  rmSync(oldDir, { recursive: true, force: true });
  if (results.every(([, ok]) => ok)) rmSync(hubDir, { recursive: true, force: true });
  else console.log(`logs kept in ${hubDir}`);
}
process.exit(results.every(([, ok]) => ok) ? 0 : 1);
