// Voice mode: one live call between the user and an agent's voice (docs/voice.md).
// The app talks to the realtime provider directly over a WebSocket (token from the hub):
// microphone → PCM 24 kHz → provider; provider audio → speaker. Transcript lines go to the
// hub as they come; tool calls of the voice go through `onToolCall` (the bridge to the agent).
import type { VoiceProvider, VoiceSession } from "@server/protocol.ts";
import { api, voiceSocketUrl } from "@/lib/api";
import { EchoGate } from "@/lib/echo-gate";

export type CallStatus = "connecting" | "listening" | "hearing" | "thinking" | "speaking" | "ended" | "error";

export interface CallSnapshot {
  status: CallStatus;
  /** Error code when status is "error" (e.g. "mic_denied", "provider_quota"). */
  error: string | null;
  startedAt: number | null;
  muted: boolean;
  soundOff: boolean;
  /** Live subtitles: what was said last, by whom. */
  caption: { speaker: "user" | "agent"; text: string } | null;
  /** 0..1, loudness of whoever speaks (for the ring). */
  level: number;
}

export interface CallStart {
  session: VoiceSession;
  connection: { provider: VoiceProvider; model: string; url: string; protocols: string[]; expiresAt: number };
  config: unknown;
}

export type ToolHandler = (name: string, args: Record<string, unknown>) => Promise<unknown>;

const RATE = 24000;
/** How long the voice may stay silent after a report it should speak about. */
const NUDGE_MS = 3000;

export class VoiceCall {
  private snap: CallSnapshot = { status: "connecting", error: null, startedAt: null, muted: false, soundOff: false, caption: null, level: 0 };
  private listeners = new Set<() => void>();
  private ws: WebSocket | null = null;
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private worklet: AudioWorkletNode | null = null;
  private output: GainNode | null = null;
  private outAnalyser: AnalyserNode | null = null;
  private inAnalyser: AnalyserNode | null = null;
  private sources = new Set<AudioBufferSourceNode>();
  private nextTime = 0;
  /** The answer being played: provider item id, when its audio started, how much is queued (ms). */
  private playing: { itemId: string; startedAt: number; queuedMs: number } | null = null;
  private meterTimer: number | null = null;
  private closed = false;
  session: VoiceSession | null = null;
  onToolCall: ToolHandler = async () => ({ ok: false, error: "not available yet" });

  constructor(
    readonly projectId: string,
    readonly agentId: string,
  ) {}

  // --- state for React (useSyncExternalStore) ---
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  snapshot = () => this.snap;
  private update(patch: Partial<CallSnapshot>) {
    this.snap = { ...this.snap, ...patch };
    for (const l of this.listeners) l();
  }

  /** Microphone first (so the browser asks right away), then the hub, then the provider. */
  async start(): Promise<void> {
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
    } catch (error) {
      return this.endBecause((error as DOMException).name === "NotAllowedError" ? "mic_denied" : "mic_unavailable");
    }
    // Hung up while the browser asked for the microphone: let it go again.
    if (this.closed) return this.releaseMic();
    let start: CallStart;
    try {
      start = await api.startVoiceCall(this.projectId, this.agentId);
    } catch (error) {
      return this.endBecause((error as Error).message || "provider_error");
    }
    if (this.closed) {
      this.releaseMic();
      void api.endVoiceCall(start.session.id).catch(() => undefined);
      return;
    }
    this.session = start.session;
    try {
      await this.setUpAudio();
    } catch {
      return this.endBecause("audio_unavailable");
    }
    // Hung up while the audio was being set up: finish() has cleaned up already, no provider.
    if (this.closed) {
      if (this.meterTimer) window.clearInterval(this.meterTimer);
      void this.ctx?.close().catch(() => undefined);
      return;
    }
    // Relayed providers (GPT-Live, Gemini) run through the hub: same events, a hub address.
    this.relayed = start.connection.url.startsWith("/");
    const ws = new WebSocket(await voiceSocketUrl(start.connection.url), start.connection.protocols);
    this.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify(start.config));
    ws.onmessage = (event) => this.handle(JSON.parse(String(event.data)));
    ws.onerror = () => this.snap.status === "connecting" && this.endBecause("provider_unreachable");
    ws.onclose = () => !this.closed && this.finish(this.snap.status === "connecting" ? "provider_unreachable" : null);
  }

  private async setUpAudio() {
    const ctx = new AudioContext({ sampleRate: RATE });
    this.ctx = ctx;
    if (ctx.state === "suspended") await ctx.resume();
    await ctx.audioWorklet.addModule(`${import.meta.env.BASE_URL}voice-capture-worklet.js`);
    const mic = ctx.createMediaStreamSource(this.stream!);
    this.inAnalyser = ctx.createAnalyser();
    this.inAnalyser.fftSize = 512;
    mic.connect(this.inAnalyser);
    this.worklet = new AudioWorkletNode(ctx, "voice-capture");
    mic.connect(this.worklet);
    this.worklet.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
      if (this.ws?.readyState !== WebSocket.OPEN || this.snap.muted || this.snap.startedAt === null) return;
      // While the voice is audible, its own echo must not count as the user (echo-gate.ts).
      for (const chunk of this.echoGate.push(new Int16Array(event.data), this.playbackLevel())) {
        this.ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: toBase64(chunk.buffer as ArrayBuffer) }));
      }
    };
    this.output = ctx.createGain();
    this.outAnalyser = ctx.createAnalyser();
    // ~43 ms, about one microphone chunk (echo gate); the ring meter reads it too.
    this.outAnalyser.fftSize = 1024;
    this.output.connect(this.outAnalyser);
    this.outAnalyser.connect(ctx.destination);
    this.meterTimer = window.setInterval(() => this.meter(), 80);
  }

  private handle(e: { type: string; [key: string]: any }) {
    switch (e.type) {
      case "session.updated":
        if (this.snap.startedAt === null) {
          this.update({ status: "listening", startedAt: Date.now() });
          this.tone("connect");
        }
        break;
      case "input_audio_buffer.speech_started":
        this.trace(this.sources.size > 0 ? "speech_started during playback" : "speech_started");
        // The user talks: the answer to their words will also cover waiting reports.
        this.responsePending = false;
        this.cancelNudge();
        this.interrupt();
        this.update({ status: "hearing" });
        break;
      case "input_audio_buffer.speech_stopped":
        this.trace("speech_stopped");
        this.update({ status: "thinking" });
        break;
      case "conversation.item.input_audio_transcription.completed": {
        const text = String(e.transcript ?? "").trim();
        if (text) {
          this.update({ caption: { speaker: "user", text } });
          this.save("user", text);
        }
        break;
      }
      case "response.output_audio.delta":
      case "response.audio.delta":
        this.play(String(e.item_id ?? ""), e.delta);
        break;
      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta": {
        const prev = this.snap.caption?.speaker === "agent" && this.snap.caption.text !== "" && !this.captionDone ? this.snap.caption.text : "";
        this.captionDone = false;
        this.update({ caption: { speaker: "agent", text: prev + String(e.delta ?? "") } });
        break;
      }
      case "response.output_audio_transcript.done":
      case "response.audio_transcript.done": {
        this.captionDone = true;
        const text = String(e.transcript ?? "").trim();
        // Talked over: the transcript has the whole answer, the user heard only its start.
        const cut = this.cutItems.delete(String(e.item_id ?? ""));
        if (text) this.save("agent", text, cut);
        break;
      }
      case "response.function_call_arguments.done":
        void this.runTool(String(e.call_id), String(e.name), String(e.arguments ?? "{}"));
        break;
      case "response.created":
        this.trace("response.created");
        this.responding = true;
        this.cancelNudge();
        break;
      case "response.done":
        this.trace("response.done");
        this.responding = false;
        this.maybeHangUp();
        if (this.sources.size === 0 && this.snap.status !== "hearing") this.update({ status: "listening" });
        if (this.responsePending && this.snap.status !== "hearing") {
          this.responsePending = false;
          this.requestResponse();
        }
        break;
      case "error": {
        const code = String(e.error?.code ?? "");
        // Harmless: truncating an item that already ended, cancelling a finished response.
        if (/truncate|cancel|not_found/i.test(code + String(e.error?.message ?? ""))) break;
        this.trace(`error ${code.replace(/[^\w.:-]/g, "").slice(0, 60)}`);
        console.warn("voice", e.error ?? e);
        break;
      }
    }
  }
  private captionDone = true;

  /** The voice said goodbye and hung up (end_call): hang up once its last words are played. */
  private hangUpWhenQuiet = false;
  private maybeHangUp() {
    if (!this.hangUpWhenQuiet || this.responding || this.sources.size > 0) return;
    window.setTimeout(() => this.hangUp(), 400);
  }

  private async runTool(callId: string, name: string, raw: string) {
    if (name === "end_call") {
      // Handled here, not on the hub: the call ends after the goodbye has been spoken.
      this.send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: callId, output: JSON.stringify({ ok: true }) } });
      this.hangUpWhenQuiet = true;
      // At the latest after a few seconds, in case no audio comes.
      window.setTimeout(() => this.hangUp(), 8000);
      this.maybeHangUp();
      return;
    }
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      // keep empty
    }
    let output: unknown;
    try {
      output = await this.onToolCall(name, args);
    } catch (error) {
      output = { ok: false, error: (error as Error).message };
    }
    this.send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: callId, output: JSON.stringify(output) } });
    // A task that went through needs no words after it: the voice confirmed it before the call
    // ("Mach ich.") and the user sees the agent working. Status, decisions and errors are spoken.
    const quiet = (name === "give_task" || name === "steer") && (output as { ok?: boolean } | null)?.ok === true;
    // A turn that was only a tool call ends without audio (Gemini sends no turn end for it):
    // the voice is waiting again, not thinking.
    if (quiet && this.snap.status === "thinking") this.update({ status: "listening" });
    if (!quiet) this.requestResponse();
  }

  /** Tells the voice something (e.g. a report from the agent) and lets it speak about it. */
  say(text: string, respond = true) {
    // The hub's relay needs to know whether to speak about it; providers spoken to directly
    // would reject the extra field.
    this.send({ type: "conversation.item.create", ...(this.relayed ? { respond } : {}), item: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
    if (respond) {
      this.requestResponse();
      this.armNudge();
    }
  }
  private relayed = false;

  /**
   * Nudge (docs/voice.md): a voice sometimes takes a report in and stays silent (seen with
   * Gemini after a task it handed over without words). If nothing is said within a few
   * seconds and the user is not talking, the voice is asked once more to speak.
   */
  private armNudge() {
    this.cancelNudge();
    this.nudgeTimer = window.setTimeout(() => this.nudge(), NUDGE_MS);
  }
  private nudge() {
    this.nudgeTimer = null;
    if (this.closed || this.snap.status === "hearing") return;
    // Still playing an earlier answer: wait until it is done.
    if (this.sources.size > 0) {
      this.nudgeTimer = window.setTimeout(() => this.nudge(), 1000);
      return;
    }
    // The answer that was asked for never came: start over.
    this.responding = false;
    this.responsePending = false;
    if (this.relayed) this.send({ type: "response.nudge" });
    else this.requestResponse();
  }
  private cancelNudge() {
    if (this.nudgeTimer !== null) window.clearTimeout(this.nudgeTimer);
    this.nudgeTimer = null;
  }
  private nudgeTimer: number | null = null;

  /**
   * Asks the voice to speak. Only one answer may run at a time: while one runs (or the user
   * talks), the request waits and is sent when the answer is done.
   */
  private requestResponse() {
    if (this.responding || this.snap.status === "hearing") {
      this.responsePending = true;
      return;
    }
    this.responding = true;
    this.send({ type: "response.create" });
  }
  private responding = false;
  private responsePending = false;

  private send(event: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(event));
  }

  private play(itemId: string, base64: string) {
    const ctx = this.ctx;
    if (!ctx || !this.output || !base64) return;
    const pcm = new Int16Array(fromBase64(base64));
    if (pcm.length === 0) return;
    const buffer = ctx.createBuffer(1, pcm.length, RATE);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) data[i] = pcm[i]! / 0x8000;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.output);
    this.cancelNudge();
    const at = Math.max(ctx.currentTime + 0.02, this.nextTime);
    source.start(at);
    this.nextTime = at + buffer.duration;
    if (!this.playing || this.playing.itemId !== itemId) this.playing = { itemId, startedAt: at, queuedMs: 0 };
    this.playing.queuedMs += buffer.duration * 1000;
    this.sources.add(source);
    source.onended = () => {
      this.sources.delete(source);
      if (this.sources.size === 0) {
        this.playing = null;
        this.maybeHangUp();
        if (this.snap.status === "speaking") this.update({ status: "listening" });
      }
    };
    if (this.snap.status !== "speaking" && this.snap.status !== "hearing") this.update({ status: "speaking" });
  }

  /** The user talks over the voice: silence at once and tell the provider how much was heard. */
  private interrupt() {
    if (this.sources.size === 0 || !this.ctx) return;
    const playing = this.playing;
    for (const s of this.sources) {
      s.onended = null;
      try {
        s.stop();
      } catch {
        // already stopped
      }
    }
    this.sources.clear();
    this.nextTime = 0;
    this.playing = null;
    this.trace("playback interrupted");
    if (playing?.itemId) {
      this.cutItems.add(playing.itemId);
      const heard = Math.max(0, Math.min(playing.queuedMs, (this.ctx.currentTime - playing.startedAt) * 1000));
      this.send({ type: "conversation.item.truncate", item_id: playing.itemId, content_index: 0, audio_end_ms: Math.round(heard) });
    }
  }

  private echoGate = new EchoGate();
  private outSamples: Float32Array<ArrayBuffer> | null = null;
  /** Loudness of what the speaker plays right now (RMS, 0 when silent or sound is off). */
  private playbackLevel(): number {
    const analyser = this.outAnalyser;
    if (!analyser || this.sources.size === 0) return 0;
    if (this.outSamples?.length !== analyser.fftSize) this.outSamples = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(this.outSamples);
    let sum = 0;
    for (const v of this.outSamples) sum += v * v;
    return Math.sqrt(sum / this.outSamples.length);
  }

  private meter() {
    const analyser = this.snap.status === "speaking" ? this.outAnalyser : this.inAnalyser;
    if (!analyser) return;
    const data = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(data);
    let sum = 0;
    for (const v of data) sum += ((v - 128) / 128) ** 2;
    const level = Math.min(1, Math.sqrt(sum / data.length) * 4);
    if (Math.abs(level - this.snap.level) > 0.03) this.update({ level });
  }

  private save(speaker: "user" | "agent", text: string, interrupted = false) {
    if (!this.session) return;
    void api.appendVoiceTranscript(this.session.id, speaker, text, interrupted).catch((error) => console.warn("voice transcript", error));
  }

  /**
   * Call timeline (docs/voice.md): providers the app talks to directly are invisible to the
   * hub, so the app reports the events that explain a cut-off. Relayed calls are traced there.
   */
  private trace(event: string) {
    if (this.relayed || !this.session) return;
    void api.traceVoiceCall(this.session.id, event).catch(() => undefined);
  }
  /** Answers the user talked over (item ids), marked in the transcript once it is complete. */
  private cutItems = new Set<string>();

  setMuted(muted: boolean) {
    this.stream?.getAudioTracks().forEach((t) => (t.enabled = !muted));
    this.update({ muted });
  }

  setSoundOff(soundOff: boolean) {
    if (this.output) this.output.gain.value = soundOff ? 0 : 1;
    this.update({ soundOff });
  }

  /** Hang up. */
  hangUp() {
    this.finish(null);
  }

  /** Ends the call with a reason the screen explains (e.g. "backgrounded"). */
  endBecause(code: string) {
    this.finish(code);
  }

  private finish(error: string | null) {
    if (this.closed) return;
    this.closed = true;
    const wasLive = this.snap.startedAt !== null;
    this.update({ status: error ? "error" : "ended", error, level: 0 });
    this.cancelNudge();
    if (this.meterTimer) window.clearInterval(this.meterTimer);
    this.interrupt();
    try {
      this.ws?.close();
    } catch {
      // closing anyway
    }
    this.stream?.getTracks().forEach((t) => t.stop());
    this.worklet?.disconnect();
    if (wasLive) this.tone("hangup");
    const ctx = this.ctx;
    window.setTimeout(() => void ctx?.close().catch(() => undefined), 600);
    if (this.session) void api.endVoiceCall(this.session.id).catch(() => undefined);
  }

  private releaseMic() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  /**
   * The page goes away (reload, tab closed, app quit) during a call: end it on the hub, so it
   * does not stay "running". keepalive lets the request outlive the page.
   */
  endOnUnload() {
    if (this.closed || !this.session) return;
    this.closed = true;
    void api.endVoiceCallOnUnload(this.session.id);
  }

  /** Short signals: a rising two-tone when connected, a falling one when the call ends. */
  private tone(kind: "connect" | "hangup") {
    const ctx = this.ctx;
    if (!ctx || ctx.state === "closed" || this.snap.soundOff) return;
    const notes = kind === "connect" ? [660, 880] : [660, 440];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      osc.type = "sine";
      const t = ctx.currentTime + i * 0.13;
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(0.12, t + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.13);
    });
  }
}

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}
