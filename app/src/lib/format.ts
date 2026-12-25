import type { Agent, ServerInfo, Project } from "@server/protocol.ts";
import type { TFunction } from "i18next";

export function projectTitle(project: Project, t: TFunction): string {
  return project.kind === "general" ? t("project.general") : project.title;
}

export function modelLabel(agent: Agent, server: ServerInfo | null, t: TFunction): string {
  if (!agent.model) return t("agent.modelDefault");
  const runtime = runtimeOf(agent, server);
  return runtime?.models.find((m) => m.id === agent.model)?.label ?? agent.model;
}

/** The agent's runtime on the computer it runs on (concept 3.1). */
export function runtimeOf(agent: Agent, server: ServerInfo | null) {
  const host = server?.hosts?.find((h) => h.id === agent.hostId);
  return (host?.runtimes ?? server?.runtimes ?? []).find((r) => r.kind === agent.runtime);
}

export const RUNTIME_LABEL: Record<Agent["runtime"], string> = { claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI" };

export function shortPath(path: string): string {
  const home = path.match(/^\/Users\/[^/]+/)?.[0];
  return home ? `~${path.slice(home.length)}` : path;
}

/** Elapsed time: "45s", "4m 0s", "1h 5m". */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function isUnread(project: { lastAgentMessageAt: number; lastReadAt: number }): boolean {
  return project.lastAgentMessageAt > project.lastReadAt;
}

export function formatTime(ms: number, language: string): string {
  const date = new Date(ms);
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return new Intl.DateTimeFormat(language, sameDay ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" }).format(date);
}

/**
 * A model id as the composer shows it: "claude-opus-5-5" → "Opus 5.5", "gpt-6.1-sol" → "GPT-6.1-Sol".
 * Uses the runtimes' own labels first, so chat and model picker always match.
 */
export function modelDisplayName(id: string, server: ServerInfo | null): string {
  const runtimes = [...(server?.runtimes ?? []), ...(server?.hosts ?? []).flatMap((h) => h.runtimes ?? [])];
  const exact = runtimes.flatMap((r) => r.models).find((m) => m.id === id && m.id !== "default");
  if (exact) return exact.label;
  const claude = id.match(/^claude-(opus|fable|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[1m\])?$/);
  if (claude) return `${claude[1]![0]!.toUpperCase()}${claude[1]!.slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ""}`;
  return id;
}
