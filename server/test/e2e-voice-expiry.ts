// A short-lived call token stops working after its time (needs keys in the Keychain, service bustlebox-voice).
import { execFileSync } from "node:child_process";
import WebSocket from "ws";
import { mintConnection } from "../src/voice-realtime.ts";
let ok = true;
for (const provider of ["openai", "xai"] as const) {
const key = execFileSync("/usr/bin/security", ["find-generic-password", "-s", "bustlebox-voice", "-a", provider, "-w"], { encoding: "utf8" }).trim();
const conn = await mintConnection(provider, key, { seconds: 10 });
const tryOpen = () => new Promise<string>((resolve) => {
  const ws = new WebSocket(conn.url, conn.protocols);
  ws.on("message", (raw) => { const e = JSON.parse(String(raw)); if (e.type === "session.created") { ws.close(); resolve("open"); } if (e.type === "error") { ws.close(); resolve("error:" + (e.error?.code ?? e.error?.message ?? "?")); } });
  ws.on("unexpected-response", (_q, res) => resolve("http " + res.statusCode));
  ws.on("error", (e) => resolve("ws error " + e.message));
  ws.on("close", (code) => resolve("closed " + code));
  setTimeout(() => resolve("timeout"), 10000);
});
const fresh = await tryOpen();
await new Promise((r) => setTimeout(r, 16000));
const later = await tryOpen();
const pass = fresh === "open" && later !== "open";
ok &&= pass;
console.log(`[${pass ? "PASS" : "FAIL"}] ${provider}: token opens a call at once (${fresh}), not after 16 s (${later})`);
}
process.exit(ok ? 0 : 1);
