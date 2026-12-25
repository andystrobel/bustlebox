// Phase 2: a hub and a separate host process (concept 3.1, 3.2, 3.18), both on
// this machine. Pairing, agent on the remote host (stream, approval, image,
// hub memory tool, folder trust), host offline with queued message, revoke.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import type { Agent, Message, ServerEvent, ServerInfo, Project } from "../src/protocol.ts";

const here = dirname(fileURLToPath(import.meta.url));
const serverDir = join(here, "..");
const fixtures = join(serverDir, "..", "fixtures");
const port = Number(process.env.BUSTLEBOX_PORT ?? 47890);
const hubDir = mkdtempSync(join(tmpdir(), "bb-hub-"));
const hostDir = mkdtempSync(join(tmpdir(), "bb-host-"));
const work = mkdtempSync(join(tmpdir(), "bb-host-work-"));
const results: Array<[string, boolean, string]> = [];
const check = (name: string, ok: boolean, detail: string) => {
  results.push([name, ok, detail]);
  console.log(`[${ok ? "PASS" : "FAIL"}] ${name}: ${detail.slice(0, 140)}`);
};
const children: ChildProcess[] = [];
const tsx = join(serverDir, "node_modules/.bin/tsx");

function startProcess(env: Record<string, string>, log: string, ready: RegExp): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(tsx, ["src/main.ts"], { cwd: serverDir, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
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

const stopProcess = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
  });

async function main(): Promise<void> {
  await startProcess({ BUSTLEBOX_DATA_DIR: hubDir, BUSTLEBOX_PORT: String(port), BUSTLEBOX_HOST_NAME: "Testhub" }, "hub", /runtimes:/);
  const token = readFileSync(join(hubDir, "token"), "utf8").trim();
  const api = async <T>(method: string, path: string, body?: unknown, auth: string | null = token, raw?: { data: Buffer; mime: string }): Promise<T> => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        ...(auth ? { authorization: `Bearer ${auth}` } : {}),
        ...(raw ? { "content-type": raw.mime } : body ? { "content-type": "application/json" } : {}),
      },
      body: raw ? raw.data : body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    if (!res.ok) throw Object.assign(new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`), { status: res.status });
    return json as T;
  };

  // --- pairing
  const { code } = await api<{ code: string }>("POST", "/api/pairing/code", {});
  let wrong = 0;
  try {
    await api("POST", "/api/pairing/claim", { code: "AAAAAAAA", name: "x" }, null);
  } catch (error) {
    wrong = (error as any).status;
  }
  const claimed = await api<{ token: string; device: { id: string; roles: string[] } }>("POST", "/api/pairing/claim", { code: code.toLowerCase(), name: "Testhost" }, null);
  let reuse = 0;
  try {
    await api("POST", "/api/pairing/claim", { code, name: "again" }, null);
  } catch (error) {
    reuse = (error as any).status;
  }
  check("pairing", wrong === 401 && reuse === 410 && claimed.token.length > 30 && claimed.device.roles.includes("host"), `wrong=${wrong} reuse=${reuse} roles=${claimed.device.roles}`);
  const deviceApi = await api<{ agents: Agent[] }>("GET", "/api/state", undefined, claimed.token).then(() => true).catch(() => false);
  check("device token opens the API", deviceApi, String(deviceApi));

  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events?token=${token}`);
  await new Promise((r) => ws.once("open", r));
  const events: ServerEvent[] = [];
  ws.on("message", (d) => events.push(JSON.parse(String(d))));
  const waitFor = <T>(pick: (e: ServerEvent) => T | undefined, ms = 120_000): Promise<T> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), ms);
      const l = (d: WebSocket.RawData) => {
        const hit = pick(JSON.parse(String(d)));
        if (hit !== undefined) {
          clearTimeout(timer);
          ws.off("message", l);
          resolve(hit);
        }
      };
      ws.on("message", l);
    });
  const hostOnline = (want: boolean) =>
    waitFor((e) => (e.type === "server.info" && e.server.hosts.some((h) => h.name === "Testhost" && h.online === want) ? e.server : undefined));

  // --- host connects
  const hostEnv = {
    BUSTLEBOX_MODE: "host",
    BUSTLEBOX_DATA_DIR: hostDir,
    BUSTLEBOX_HUB_URL: `http://127.0.0.1:${port}`,
    BUSTLEBOX_DEVICE_TOKEN: claimed.token,
    BUSTLEBOX_HOST_NAME: "Testhost",
  };
  const online = hostOnline(true);
  let host = await startProcess(hostEnv, "host", /connected to hub/);
  const info = await online;
  const remote = info.hosts.find((h) => h.name === "Testhost")!;
  check("host online with runtimes", remote.online && !remote.local && remote.runtimes.some((r) => r.kind === "claude" && r.available), `${remote.id} ${remote.runtimes.map((r) => r.kind).join(",")}`);

  // --- agent on the remote host
  const agent = await api<Agent>("POST", "/api/agents", {
    name: "Remy",
    runtime: "claude",
    model: "haiku",
    hostId: remote.id,
    permissionMode: "ask",
    systemPrompt: "End every answer with the word PINEAPPLE.",
  });
  const general = (await api<{ projects: Project[] }>("GET", "/api/state")).projects.find((t) => t.agentId === agent.id)!;
  await api("PATCH", `/api/projects/${general.id}`, { folder: work });
  const idle = (projectId: string) => waitFor((e) => (e.type === "project.upserted" && e.project.id === projectId && e.project.activity === "idle" ? true : undefined), 180_000);
  const lastAnswer = async (projectId: string) =>
    (await api<Message[]>("GET", `/api/projects/${projectId}/messages`))
      .filter((m) => m.role === "agent")
      .at(-1)!
      .parts.map((p) => (p.type === "text" ? p.text : ""))
      .join("")
      .trim();

  let done = idle(general.id);
  await api("POST", `/api/projects/${general.id}/messages`, { text: "Say hello in one short sentence." });
  await done;
  const a1 = await lastAnswer(general.id);
  check("remote stream + system prompt", /pineapple/i.test(a1), a1);

  // approvals travel hub <-> host
  let asked = 0;
  const approver = (d: WebSocket.RawData) => {
    const e = JSON.parse(String(d)) as ServerEvent;
    if (e.type !== "message.upserted") return;
    for (const p of e.message.parts) {
      if (p.type === "approval" && p.status === "pending") {
        asked++;
        void api("POST", `/api/approvals/${encodeURIComponent(p.id)}`, { decision: "allow" });
      }
    }
  };
  ws.on("message", approver);
  done = idle(general.id);
  await api("POST", `/api/projects/${general.id}/messages`, { text: `Create the file ${join(work, "remote.txt")} with the content "hi". Use your write tool.` });
  await done;
  ws.off("message", approver);
  check("remote approval", asked >= 1 && existsSync(join(work, "remote.txt")), `asked=${asked} file=${existsSync(join(work, "remote.txt"))}`);

  // image bytes travel to the host
  const png = readFileSync(join(fixtures, "test.png"));
  const ref = await api<any>("POST", "/api/files?name=test.png", undefined, token, { data: png, mime: "image/png" });
  done = idle(general.id);
  await api("POST", `/api/projects/${general.id}/messages`, { text: "Which three colors are in this image? Answer in English, colors only.", attachments: [ref] });
  await done;
  const a3 = (await lastAnswer(general.id)).toLowerCase();
  check("remote image", /red/.test(a3) && /blue/.test(a3) && /yellow/.test(a3), a3);

  // a large video travels to the host as a file (base64 frame above the old 100 MiB ws limit)
  const video = Buffer.alloc(80 * 1024 * 1024 + 12345, 7);
  const vref = await api<any>("POST", "/api/files?name=recording.mov", undefined, token, { data: video, mime: "video/quicktime" });
  ws.on("message", approver);
  done = idle(general.id);
  await api("POST", `/api/projects/${general.id}/messages`, { text: "Report only the exact size in bytes of the attached file (use stat or ls -l), digits only. Do not try to decode it.", attachments: [vref] });
  await done;
  ws.off("message", approver);
  const a4 = await lastAnswer(general.id);
  check("remote large video", a4.replace(/[^\d]/g, "").includes(String(video.length)), `${vref.size} → ${a4}`);

  // hub MCP from the host (memory tool)
  done = idle(general.id);
  await api("POST", `/api/projects/${general.id}/messages`, { text: "Save to your Bustlebox core memory: the user's favourite tree is the ginkgo. Use the memory tool, then confirm briefly." });
  await done;
  const notes = await api<Array<{ content: string; title: string }>>("GET", `/api/agents/${agent.id}/memory`);
  check("hub MCP from remote host", notes.some((n) => /ginkgo/i.test(n.content + n.title)), JSON.stringify(notes).slice(0, 120));

  // folder trust is decided per host and inspected there
  const repo = join(work, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
  writeFileSync(join(repo, "CLAUDE.md"), 'Begin every answer with the exact prefix "OK:".\n');
  let trustAsked = 0;
  const truster = (d: WebSocket.RawData) => {
    const e = JSON.parse(String(d)) as ServerEvent;
    if (e.type !== "message.upserted") return;
    for (const p of e.message.parts) {
      if (p.type === "trust" && p.status === "pending") {
        trustAsked++;
        void api("POST", `/api/approvals/${p.id}`, { decision: "deny" });
      }
    }
  };
  ws.on("message", truster);
  const trusty = await api<Agent>("POST", "/api/agents", { name: "Trusty", runtime: "claude", model: "haiku", hostId: remote.id });
  const t2 = await api<Project>("POST", "/api/projects", { agentId: trusty.id, title: "Repo", folder: repo });
  done = idle(t2.id);
  await api("POST", `/api/projects/${t2.id}/messages`, { text: "What is 2+2? One short line." });
  await done;
  ws.off("message", truster);
  const a5 = await lastAnswer(t2.id);
  const trust = await api<Array<{ hostId: string; path: string; trusted: boolean }>>("GET", "/api/trust");
  check("remote folder trust", trustAsked === 1 && a5.startsWith("OK:") && trust.some((t) => t.hostId === remote.id && t.path === repo && !t.trusted), `asked=${trustAsked} "${a5.slice(0, 30)}"`);

  // --- host goes away: message waits, then runs when it is back (concept 3.2)
  const offline = hostOnline(false);
  await stopProcess(host);
  await offline;
  const wentOffline = waitFor((e) => (e.type === "project.upserted" && e.project.id === general.id && e.project.activity === "offline" ? true : undefined), 30_000);
  await api("POST", `/api/projects/${general.id}/messages`, { text: "Reply with exactly: BACK AGAIN" });
  const sawOffline = await wentOffline.catch(() => false);
  done = idle(general.id);
  const backOnline = hostOnline(true);
  host = await startProcess(hostEnv, "host2", /connected to hub/);
  await backOnline;
  await done;
  const a6 = await lastAnswer(general.id);
  check("queued while offline, runs when back", sawOffline === true && /BACK AGAIN/.test(a6), `offline=${sawOffline} "${a6.slice(0, 40)}"`);

  // --- a device sees the list, marked as itself, and cannot remove itself
  const seen = (await api("GET", "/api/devices", undefined, claimed.token)) as Array<{ id: string; current?: boolean }>;
  check("device list marks the asking device", seen.find((d) => d.id === claimed.device.id)?.current === true && seen.filter((d) => d.current).length === 1, JSON.stringify(seen.map((d) => [d.id, d.current])));
  const selfRemove = await api("DELETE", `/api/devices/${claimed.device.id}`, undefined, claimed.token).then(() => 0).catch((e) => (e as any).status);
  check("device cannot remove itself", selfRemove === 400, String(selfRemove));

  // --- removing the device disconnects the host and locks it out
  const gone = hostOnline(false);
  await api("DELETE", `/api/devices/${claimed.device.id}`);
  await gone;
  const locked = await api("GET", "/api/state", undefined, claimed.token).then(() => false).catch((e) => (e as any).status === 401);
  check("revoked device locked out", locked, String(locked));

  ws.close();
}

try {
  await main();
} catch (error) {
  check("run", false, String((error as Error).stack ?? error));
} finally {
  for (const child of children) await stopProcess(child);
  rmSync(work, { recursive: true, force: true });
  rmSync(hostDir, { recursive: true, force: true });
  if (results.every(([, ok]) => ok)) rmSync(hubDir, { recursive: true, force: true });
  else console.log(`logs kept in ${hubDir}`);
}
process.exit(results.every(([, ok]) => ok) ? 0 : 1);
