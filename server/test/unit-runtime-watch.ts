// CLI updates are picked up without a restart: fingerprint by stat, rescan once the file settled.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeRegistry, runtimeFingerprint } from "../src/runtimes.ts";

let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const root = mkdtempSync(join(tmpdir(), "bb-watch-"));
const bin = join(root, "bin");
mkdirSync(bin);
const install = (version: string) => {
  const target = join(root, "versions", version);
  mkdirSync(join(root, "versions"), { recursive: true });
  writeFileSync(target, `#!/bin/sh\necho ${version}\n`);
  chmodSync(target, 0o755);
  rmSync(join(bin, "claude"), { force: true });
  symlinkSync(target, join(bin, "claude"));
};

const empty = runtimeFingerprint(bin);
check("no CLI installed", empty === "claude:-|codex:-|gemini:-", empty);
install("1.0.0");
const v1 = runtimeFingerprint(bin);
check("install changes the fingerprint", v1 !== empty);
check("unchanged files give the same fingerprint", runtimeFingerprint(bin) === v1);
install("1.0.1");
const v2 = runtimeFingerprint(bin);
check("update (new symlink target) changes the fingerprint", v2 !== v1);

// Watch logic, with the expensive scan replaced by a counter.
const registry = new RuntimeRegistry({ load: () => ({}), save: () => undefined });
let scans = 0;
let notified = 0;
registry.path = bin;
(registry as any).fingerprint = runtimeFingerprint(bin);
registry.refresh = async () => {
  scans++;
  (registry as any).fingerprint = runtimeFingerprint(bin);
  return [];
};
registry.watch(() => notified++, 40);
await sleep(200);
check("no rescan while nothing changes", scans === 0, `scans=${scans}`);
install("1.0.2");
await sleep(30);
check("no rescan before the file settled", scans === 0, `scans=${scans}`);
await sleep(250);
check("exactly one rescan after an update", scans === 1 && notified === 1, `scans=${scans} notified=${notified}`);
await sleep(200);
check("no further rescans afterwards", scans === 1, `scans=${scans}`);
registry.unwatch();
install("1.0.3");
await sleep(200);
check("unwatch stops checking", scans === 1, `scans=${scans}`);

rmSync(root, { recursive: true, force: true });
if (!ok) process.exit(1);
