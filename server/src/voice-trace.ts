// Call timeline (docs/voice.md, "Call timeline"): when something in a call hangs, this shows
// where. One JSON line per event with time, call, source and event type — never words, audio
// or file names. Repeats of the same event (audio chunks) are folded into one line with a count.
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

export type TraceSource = "app" | "provider" | "relay" | "bridge";

const MAX_BYTES = 2 * 1024 * 1024;

let file: string | null = null;
const last = new Map<string, { source: TraceSource; event: string; at: number; count: number }>();
// `at` of a folded entry is the time of its latest repeat: the fold line shows when a stream ended.

/** Turns the timeline on: <dataDir>/logs/voice-calls.log (one older file is kept as .1). */
export function enableCallTrace(dataDir: string): void {
  const dir = join(dataDir, "logs");
  mkdirSync(dir, { recursive: true });
  file = join(dir, "voice-calls.log");
}

/** Records one event of a call. `event` is a type name, never content. */
export function traceCall(call: string | null, source: TraceSource, event: string): void {
  if (!file) return;
  const key = call ?? "-";
  const now = Date.now();
  const prev = last.get(key);
  if (prev && prev.source === source && prev.event === event) {
    prev.count++;
    prev.at = now;
    return;
  }
  if (prev && prev.count > 1) write(key, prev.source, `${prev.event} ×${prev.count} last`, prev.at);
  last.set(key, { source, event, at: now, count: 1 });
  write(key, source, event, now);
}

/** The call ended: writes what was still folded and forgets it. */
export function endCallTrace(call: string | null): void {
  const key = call ?? "-";
  const prev = last.get(key);
  if (prev && prev.count > 1) write(key, prev.source, `${prev.event} ×${prev.count} last`, prev.at);
  last.delete(key);
}

function write(call: string, source: TraceSource, event: string, at: number): void {
  const target = file;
  if (!target) return;
  try {
    if (statSync(target).size > MAX_BYTES) renameSync(target, `${target}.1`);
  } catch {
    // no file yet
  }
  try {
    // Synchronous, so lines keep their order; few lines per call (repeats are folded).
    appendFileSync(target, `${JSON.stringify({ t: new Date(at).toISOString(), call, src: source, ev: event })}\n`, { mode: 0o600 });
  } catch (error) {
    console.warn("voice trace", (error as Error).message);
  }
}

/** A short type label for a Gemini Live message (keys only, no content). */
export function geminiLabel(m: Record<string, any>): string {
  const parts: string[] = [];
  for (const key of Object.keys(m)) {
    if (key === "serverContent" && m.serverContent && typeof m.serverContent === "object") {
      const sc = Object.keys(m.serverContent).filter((k) => k !== "inputTranscription" && k !== "outputTranscription");
      if (sc.length) parts.push(`serverContent:${sc.sort().join("+")}`);
    } else if (key === "toolCall") {
      parts.push(`toolCall:${(m.toolCall?.functionCalls ?? []).map((c: { name?: string }) => c.name).join("+")}`);
    } else if (key !== "usageMetadata" && key !== "sessionResumptionUpdate") parts.push(key);
  }
  return parts.join(" ");
}
