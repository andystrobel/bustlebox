// Agent workspace with real CLIs: the agent writes its knowledge into its own
// workspace (never into the user's folder), finds it from other projects, and
// deleting a project removes its folder, transcripts and attachments.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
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
const files = (dir: string, base_ = dir): string[] =>
  !existsSync(dir)
    ? []
    : readdirSync(dir).flatMap((name) => {
        const p = join(dir, name);
        return statSync(p).isDirectory() ? files(p, base_) : [p.slice(base_.length + 1)];
      });
const snapshot = (dir: string) => new Map(files(dir).map((f) => [f, readFileSync(join(dir, f), "utf8")]));
const changed = (before: Map<string, string>, dir: string) => files(dir).filter((f) => before.get(f) !== readFileSync(join(dir, f), "utf8"));

let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};

const HANDOVER = `# Übergabe Checkout-Redesign (aus Projekt „Shop App“)
Stand: 2026-11-30

## Entscheidungen
- Payment Flow hat 4 Schritte: Warenkorb prüfen, Adresse eingeben, Zahlart wählen, Bestellung bestätigen.
- Versand-Default: Standard, Nutzer kann auf Express umstellen, wenn der Artikel lagernd ist.
- Session-Timeout: 90 Sekunden, danach neuer Code.

## Offen
- Wording für den Genehmigungshinweis ist noch nicht mit Legal abgestimmt.
`;

const runtimes = (process.env.E2E_RUNTIMES?.split(",") ?? ["claude", "codex", "gemini"]) as Array<Agent["runtime"]>;
for (const runtime of runtimes) {
  const model = runtime === "claude" ? (process.env.E2E_CLAUDE_MODEL ?? "haiku") : null;
  const agent = await api<Agent>("POST", "/api/agents", { name: `Ws-${runtime}`, runtime, model, responseStyle: "brief", permissionMode: "bypass" });
  const workspace = join(dataDir, "workspaces", agent.id);
  const repo = join(realpathSync("/tmp"), `bb-ws-repo-${runtime}`);
  rmSync(repo, { recursive: true, force: true });
  rmSync(join(homedir(), ".claude", "projects", repo.replace(/[^A-Za-z0-9]/g, "-")), { recursive: true, force: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "price.ts"), "export const VAT_RATE = 0.19;\n");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: repo });
  const repoClean = () => execFileSync("git", ["status", "--porcelain", "-uall"], { cwd: repo }).toString().trim();

  const checkout = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Checkout-Redesign", folder: repo });
  const flux = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Flux Design System" });
  const checkoutDir = join(workspace, "projects", "checkout-redesign");
  const fluxDir = join(workspace, "projects", "flux-design-system");

  // 1. Handover as an attachment, in a project with the user's repository.
  const upload = await fetch(`${base}/api/files?name=Checkout-Uebergabe.md`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "text/markdown" },
    body: HANDOVER,
  });
  const ref = (await upload.json()) as AttachmentRef;
  await ask(checkout.id, "Hier ist die Übergabe aus dem Projekt eines Kollegen. Schau sie dir an, das Wissen brauchst du, damit wir hier weiterarbeiten können.", [ref]);
  const kept = files(checkoutDir).filter((f) => /90/.test(readFileSync(join(checkoutDir, f), "utf8")));
  check(`${runtime}: handover kept in the workspace`, kept.length > 0 && repoClean() === "", `files=[${files(checkoutDir).join(", ")}] repo=[${repoClean()}]`);

  // 1b. A changed decision updates the stored handover instead of leaving it stale.
  await ask(checkout.id, "Kleine Änderung: Wir haben uns umentschieden, der Session-Timeout beträgt ab jetzt 120 Sekunden.");
  const updated = files(checkoutDir).filter((f) => /\b120\b/.test(readFileSync(join(checkoutDir, f), "utf8")));
  // A current value of 90 s is stale; mentioning it as the old value ("from 90 to 120", struck through) is fine.
  const staleLines = files(checkoutDir).flatMap((f) =>
    readFileSync(join(checkoutDir, f), "utf8").split("\n").filter((l) => /\b90\s*Sek/i.test(l) && !/\b120\b|~~|vorher|alt|bisher|ursprünglich|statt/i.test(l)).map((l) => `${f}: ${l.trim()}`),
  );
  const stale = staleLines;
  check(`${runtime}: changed decision updates the handover`, updated.length > 0 && stale.length === 0, `updated=[${updated.join(", ")}] stale=[${stale.join(", ")}]`);

  // 2. Code in the user's folder: only code changes there.
  await ask(checkout.id, "Füge in src/price.ts eine Funktion netToGross(net: number) hinzu, die aus einem Nettopreis den Bruttopreis mit VAT_RATE berechnet.");
  const status = repoClean();
  check(`${runtime}: code only in the repository`, status === "M src/price.ts", `repo=[${status.replace(/\n/g, "; ")}]`);

  // 3. Planning without a folder: a plan file in the project's workspace folder.
  await ask(flux.id, "Lass uns planen, wie wir die Button-Komponente in drei Größen (S, M, L) aufteilen, mit Tokens für Höhe, Padding und Schriftgröße. Mach bitte einen Plan.");
  check(`${runtime}: plan in the workspace`, files(fluxDir).some((f) => f.endsWith(".md")), `files=[${files(fluxDir).join(", ")}]`);

  // 4. Knowledge of another project, found from here.
  const answer = await ask(flux.id, "Wie lange ist eigentlich der Session-Timeout im Payment Flow? Antworte kurz.");
  check(`${runtime}: finds knowledge of another project`, /\b120\b/.test(answer), answer.slice(0, 160).replace(/\n/g, " "));

  // 5. Knowledge for several projects goes to shared/.
  const sharedBefore = snapshot(join(workspace, "shared"));
  await ask(flux.id, "Recherchiere bitte kurz, welche WCAG-2.2-Kontrastanforderungen für Buttons und Textfelder gelten. Das brauchen wir in allen Projekten, nicht nur hier.");
  const sharedNew = changed(sharedBefore, join(workspace, "shared"));
  check(`${runtime}: shared knowledge in shared/`, sharedNew.length > 0, `shared=[${sharedNew.join(", ")}]`);

  // 6. Deleting the project removes its workspace folder, the CLI transcripts and the attachment; the repository stays.
  await api("DELETE", `/api/projects/${checkout.id}`);
  await new Promise((r) => setTimeout(r, 3000));
  const claudeDir = join(homedir(), ".claude", "projects", repo.replace(/[^A-Za-z0-9]/g, "-"));
  const transcripts = existsSync(claudeDir) && readdirSync(claudeDir).some((f) => f.endsWith(".jsonl"));
  const attachmentGone = !readdirSync(join(dataDir, "files")).some((f) => f.startsWith(ref.sha256));
  check(
    `${runtime}: delete removes everything of the project`,
    !existsSync(checkoutDir) && existsSync(fluxDir) && existsSync(join(repo, "src", "price.ts")) && !transcripts && attachmentGone,
    `checkoutDir=${existsSync(checkoutDir)} transcripts=${transcripts} attachmentGone=${attachmentGone}`,
  );

  // 7. Deleting the agent removes its workspace.
  await api("DELETE", `/api/agents/${agent.id}`);
  await new Promise((r) => setTimeout(r, 2000));
  check(`${runtime}: delete agent removes the workspace`, !existsSync(workspace));
  rmSync(repo, { recursive: true, force: true });
}

ws.close();
process.exit(ok ? 0 : 1);
