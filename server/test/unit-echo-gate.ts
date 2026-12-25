// Echo gate of voice calls (docs/voice.md, "Echo gate").
// Usage: node_modules/.bin/tsx test/unit-echo-gate.ts
import { EchoGate, rms } from "../../app/src/lib/echo-gate.ts";

let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};

/** A 40 ms chunk of noise at the given RMS level. */
const chunk = (level: number) => {
  const out = new Int16Array(960);
  for (let i = 0; i < out.length; i++) out[i] = Math.round((Math.random() * 2 - 1) * Math.sqrt(3) * level * 0x7fff);
  return out;
};
const silent = (chunks: Int16Array[]) => chunks.every((c) => rms(c) === 0);

// Nobody speaks: everything passes untouched.
{
  const gate = new EchoGate();
  const c = chunk(0.05);
  const out = gate.push(c, 0);
  check("voice quiet: microphone passes", out.length === 1 && out[0] === c);
}

// The voice speaks, the microphone hears a weak echo (with latency at the start): all silence.
{
  const gate = new EchoGate();
  let leaked = 0;
  for (let i = 0; i < 100; i++) {
    const echo = i < 3 ? 0.0005 : 0.1 * 0.15; // cancellation leaves 15 % of the playback level
    if (!silent(gate.push(chunk(echo), 0.1))) leaked++;
  }
  check("residual echo is replaced by silence", leaked === 0, `${leaked} chunks leaked`);
}

// No cancellation at all (echo as loud as the playback): still no false barge-in.
{
  const gate = new EchoGate();
  let leaked = 0;
  for (let i = 0; i < 100; i++) if (!silent(gate.push(chunk(i < 2 ? 0 : 0.09), 0.1))) leaked++;
  check("full echo without cancellation stays out", leaked === 0, `${leaked} chunks leaked`);
}

// The user talks over the voice: after a short moment it passes, with the held start.
{
  const gate = new EchoGate();
  for (let i = 0; i < 50; i++) gate.push(chunk(0.01), 0.1);
  const sent: Int16Array[][] = [];
  for (let i = 0; i < 6; i++) sent.push(gate.push(chunk(0.12), 0.1));
  const opened = sent.findIndex((s) => !silent(s));
  check("barge-in opens the gate within ~120 ms", opened >= 0 && opened <= 2, `opened at chunk ${opened}`);
  check("held start of the words is sent on opening", (sent[opened]?.length ?? 0) > 1, `${sent[opened]?.length} chunks`);
  check("stays open while the user talks", sent.slice(opened).every((s) => !silent(s)));
}

// After the voice stops, the gate opens again on its own within the room's tail.
{
  const gate = new EchoGate();
  for (let i = 0; i < 20; i++) gate.push(chunk(0.01), 0.1);
  let passedAt = -1;
  for (let i = 0; i < 30 && passedAt < 0; i++) if (!silent(gate.push(chunk(0.03), 0))) passedAt = i;
  check("gate releases after the voice ends", passedAt >= 0 && passedAt <= 20, `after ${passedAt} chunks`);
}

process.exit(ok ? 0 : 1);
