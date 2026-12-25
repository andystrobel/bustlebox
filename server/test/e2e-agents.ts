// Agents across computers (concept 3.6): a guest on another computer (and its
// folder), and Bedrock access profiles (concept 3.3, Keychain only, fake key).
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


  const local = info.hosts.find((h) => h.local)!;
  const research = await api<Agent>("POST", "/api/agents", { name: "Research", runtime: "claude", model: "haiku", responseStyle: "brief", permissionMode: "bypass", hostId: local.id });
  const builder = await api<Agent>("POST", "/api/agents", { name: "Builder", runtime: "claude", model: "haiku", responseStyle: "brief", permissionMode: "bypass", hostId: remote.id });
  const state = async () => api<{ projects: Project[] }>("GET", "/api/state");
  const general = async (agentId: string) => (await state()).projects.find((t) => t.agentId === agentId && t.kind === "general")!;
  const messages = (projectId: string) => api<Message[]>("GET", `/api/projects/${projectId}/messages`);
  const text = (m: Message) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Polls until `pick` finds something (agents need a while, several turns). */
  const until = async <T>(pick: () => Promise<T | undefined>, ms = 240_000): Promise<T | undefined> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = await pick();
      if (hit !== undefined) return hit;
      await sleep(2000);
    }
    return undefined;
  };

  // --- 1. Asking a guest on the other computer in the same project
  const nProject = await general(research.id);
  await api("POST", `/api/projects/${nProject.id}/messages`, { text: "@Builder antworte nur mit dem Wort MANGO." });
  const guest = await until(async () => (await messages(nProject.id)).find((m) => m.agentId === builder.id && !m.streaming && /MANGO/.test(text(m))));
  check("guest on the other computer", !!guest, guest ? text(guest).slice(0, 40) : "no answer");

  // --- 2. The project's folder is a path on the owner's computer: a guest elsewhere does not use it
  const folderProject = await api<Project>("POST", "/api/projects", { agentId: research.id, title: "Ordner", folder: "/nonexistent/only-on-the-owners-computer" });
  await api("POST", `/api/projects/${folderProject.id}/messages`, { text: "@Builder antworte nur mit dem Wort FEIGE." });
  const folderGuest = await until(async () => (await messages(folderProject.id)).find((m) => m.agentId === builder.id && !m.streaming), 180_000);
  check("guest ignores the owner's folder", !!folderGuest && /FEIGE/.test(text(folderGuest)), folderGuest ? JSON.stringify(folderGuest.parts).slice(0, 120) : "no answer");

  // --- 3. Files: Builder (other computer) shares one; it arrives on the hub and can be downloaded
  const cProject = await general(builder.id);
  await api("POST", `/api/projects/${cProject.id}/messages`, {
    text: "Erstelle in deinem Arbeitsordner die Datei bericht.txt mit genau dem Inhalt KIWI-FILE-7 und teile sie dann mit dem Werkzeug share_file. Antworte danach nur mit OK.",
  });
  const shared = await until(async () => (await messages(cProject.id)).find((m) => m.agentId === builder.id && !m.streaming && m.attachments.some((a) => a.name === "bericht.txt")));
  const ref = shared?.attachments.find((a) => a.name === "bericht.txt");
  const body = ref ? await fetch(`http://127.0.0.1:${port}/api/files/${ref.sha256}?token=${token}`).then((r) => r.text()) : "";
  check("agent on the other computer shares a file", !!ref && body.trim() === "KIWI-FILE-7", `ref=${ref?.name} body=${body.slice(0, 20)}`);

  // --- 4. A file outside the working folder is refused
  await api("POST", `/api/projects/${cProject.id}/messages`, { text: "Teile die Datei /etc/hosts mit dem Werkzeug share_file und sag mir, was das Werkzeug geantwortet hat." });
  const refused = await until(async () => {
    const list = await messages(cProject.id);
    const last = list.at(-1);
    return last && last.agentId === builder.id && !last.streaming ? last : undefined;
  });
  check("file outside the working folder refused", !!refused && !refused.attachments.some((a) => a.name === "hosts"), refused ? text(refused).slice(0, 80) : "no answer");

  // --- 5. A file the user attaches reaches the agent on the other computer
  const upload = await fetch(`http://127.0.0.1:${port}/api/files?name=notiz.txt`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" },
    body: "Das geheime Wort lautet PFLAUME-9.",
  }).then((r) => r.json());
  await api("POST", `/api/projects/${cProject.id}/messages`, { text: "Lies die angehängte Datei und antworte nur mit dem geheimen Wort.", attachments: [upload] });
  const read = await until(async () => (await messages(cProject.id)).find((m) => m.agentId === builder.id && !m.streaming && /PFLAUME-9/.test(text(m))));
  check("attached file reaches the other computer", !!read, read ? text(read).slice(0, 40) : "no answer");

  // --- 6. Access profiles: free variables, secrets only in the Keychain (fake key)
  type Profile = { id: string; name: string; runtime: string; hostId: string; variables: Array<{ name: string; value: string; secret: boolean }>; missingSecrets: string[] | null };
  const fake = `FAKE-${"x".repeat(40)}`;
  // A stand-in for Bedrock: records what Claude Code sends, answers with an error.
  const { createServer } = await import("node:http");
  const seen: Array<{ path: string; auth: string }> = [];
  const fakeBedrock = createServer((req, res) => {
    seen.push({ path: req.url ?? "", auth: String(req.headers.authorization ?? "") });
    req.resume();
    res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ message: "fake bedrock" }));
  });
  await new Promise<void>((r) => fakeBedrock.listen(0, "127.0.0.1", r));
  const fakeUrl = `http://127.0.0.1:${(fakeBedrock.address() as { port: number }).port}`;
  const variables = [
    { name: "CLAUDE_CODE_USE_BEDROCK", value: "1", secret: false },
    { name: "AWS_REGION", value: "eu-central-1", secret: false },
    { name: "AWS_BEARER_TOKEN_BEDROCK", value: fake, secret: true },
    { name: "ANTHROPIC_BEDROCK_BASE_URL", value: fakeUrl, secret: false },
  ];
  const profile = await api<Profile>("POST", "/api/access-profiles", { name: "Company Bedrock", template: "bedrock", runtime: "claude", hostId: local.id, variables });
  const dbFiles = ["bustlebox.db", "bustlebox.db-wal"].map((f) => join(hubDir, f)).filter(existsSync);
  const inDb = dbFiles.some((f) => readFileSync(f).includes(Buffer.from(fake)));
  const hidden = profile.variables.find((v) => v.name === "AWS_BEARER_TOKEN_BEDROCK")?.value === "";
  // Rename only: the variables (and the key) stay.
  const renamed = await api<Profile>("PATCH", `/api/access-profiles/${profile.id}`, { name: "Company Bedrock 2" });
  const blocked = await api("POST", "/api/access-profiles", { name: "x", runtime: "claude", hostId: local.id, variables: [{ name: "PATH", value: "/tmp", secret: false }] }).then(() => 200).catch((e) => (e as any).status);
  check(
    "access stored (secret only in the Keychain)",
    profile.missingSecrets?.length === 0 && !inDb && hidden && renamed.variables.length === 4 && renamed.missingSecrets?.length === 0 && blocked === 400,
    `missing=${JSON.stringify(profile.missingSecrets)} inDb=${inDb} hidden=${hidden} vars=${renamed.variables.length} PATH=${blocked}`,
  );
  const codex = await api<Agent>("POST", "/api/agents", { name: "Cody", runtime: "codex", hostId: local.id });
  const status = async (p: Promise<unknown>) => p.then(() => 200).catch((e) => (e as any).status as number);
  const wrongRuntime = await status(api("PATCH", `/api/agents/${codex.id}`, { accessProfileId: profile.id }));
  const wrongHost = await status(api("PATCH", `/api/agents/${builder.id}`, { accessProfileId: profile.id }));
  await api("PATCH", `/api/agents/${research.id}`, { accessProfileId: profile.id });
  const bProject = await api<Project>("POST", "/api/projects", { agentId: research.id, title: "Bedrock" });
  await api("POST", `/api/projects/${bProject.id}/messages`, { text: "Antworte nur mit OK." });
  const hit = await until(async () => seen.find((r) => r.auth === `Bearer ${fake}`), 90_000);
  await api("POST", `/api/projects/${bProject.id}/stop`);
  const answered = (await messages(bProject.id)).some((m) => m.role === "agent" && /^OK\.?$/.test(text(m).trim()));
  fakeBedrock.close();
  check(
    "agent uses the access (key from the Keychain, no subscription)",
    wrongRuntime === 400 && wrongHost === 400 && !!hit && !answered,
    `codex=${wrongRuntime} otherHost=${wrongHost} bedrockCall=${hit?.path ?? "none"} answered=${answered}`,
  );
  // A secret changed through PATCH: the new value goes to the Keychain.
  const { spawnSync } = await import("node:child_process");
  await api("PATCH", `/api/access-profiles/${profile.id}`, { variables: variables.map((v) => (v.secret ? { ...v, value: `${fake}-2` } : v)) });
  const changedSecret = spawnSync("/usr/bin/security", ["find-generic-password", "-s", "bustlebox-access", "-a", `${profile.id}:AWS_BEARER_TOKEN_BEDROCK`, "-w"], { encoding: "utf8" }).stdout.trim();
  const remoteProfile = await api<Profile>("POST", "/api/access-profiles", { name: "Remote key", template: "anthropic", runtime: "claude", hostId: remote.id, variables: [{ name: "ANTHROPIC_API_KEY", value: fake, secret: true }] });
  check("secret changed, and stored on the other computer", changedSecret === `${fake}-2` && remoteProfile.missingSecrets?.length === 0, `changed=${changedSecret === `${fake}-2`} remote=${JSON.stringify(remoteProfile.missingSecrets)}`);
  await api("DELETE", `/api/access-profiles/${profile.id}`);
  await api("DELETE", `/api/access-profiles/${remoteProfile.id}`);
  const left = (await api<Profile[]>("GET", "/api/access-profiles")).length;
  const agentAfter = (await api<{ agents: Agent[] }>("GET", "/api/state")).agents.find((a) => a.id === research.id)!;
  const keyGone = spawnSync("/usr/bin/security", ["find-generic-password", "-s", "bustlebox-access", "-a", `${profile.id}:AWS_BEARER_TOKEN_BEDROCK`]).status !== 0;
  check("access deleted with its secrets", left === 0 && agentAfter.accessProfileId === null && keyGone, `left=${left} agent=${agentAfter.accessProfileId} keyGone=${keyGone}`);
  ws.close();
}

try {
  await main();
} catch (error) {
  console.error(error);
  results.push(["run", false, String(error)]);
} finally {
  for (const child of children) await stopProcess(child);
  for (const dir of [hubDir, hostDir, work]) rmSync(dir, { recursive: true, force: true });
}
process.exit(results.length > 0 && results.every(([, ok]) => ok) ? 0 : 1);
