// Voice relay (docs/voice.md, "Relay"): providers without short-lived browser tokens or with
// their own protocol (GPT-Live, Gemini Live) run through the hub. The app opens
// /api/voice/relay?ticket=… and speaks the same events it speaks with OpenAI Realtime; an
// adapter per provider translates both ways and holds the provider connection with the key.
import WebSocket from "ws";
import type { VoiceProvider } from "./protocol.ts";
import { PROVIDERS } from "./voice-realtime.ts";
import { endCallTrace, geminiLabel, traceCall } from "./voice-trace.ts";

/** Events to and from the app, in the OpenAI Realtime shape the app already handles. */
export type AppEvent = { type: string; [key: string]: unknown };

export interface RelayContext {
  /** The provider's API key (never sent to the app). */
  key: string;
  /** A voice sample (agent settings), not a call. */
  preview: boolean;
  /** To the app. */
  emit(event: AppEvent): void;
  /** The provider connection ended (error code or null). */
  closed(code: string | null): void;
  /** Notes a provider event in the call timeline (type only, no content). */
  trace(event: string): void;
}

export interface RelayAdapter {
  /** An event from the app. */
  fromApp(event: AppEvent): void;
  /** The app hung up or went away. */
  close(): void;
}

export type AdapterFactory = (ctx: RelayContext) => RelayAdapter;

/** Connects an app socket to a provider adapter. */
export function relay(app: WebSocket, provider: VoiceProvider, factory: AdapterFactory, options: { key: string; preview: boolean; sessionId?: string | null }): void {
  let open = true;
  // Voice samples are not calls: no timeline.
  const call = options.preview ? null : (options.sessionId ?? null);
  const trace = (source: "app" | "provider" | "relay", event: string) => {
    if (call && event) traceCall(call, source, event);
  };
  trace("relay", `open ${provider}`);
  const adapter = factory({
    key: options.key,
    preview: options.preview,
    emit: (event) => {
      if (!QUIET_TO_APP.has(event.type)) trace("relay", `→app ${event.type}${event.type === "response.function_call_arguments.done" ? ` ${String(event.name)}` : ""}`);
      if (app.readyState === WebSocket.OPEN) app.send(JSON.stringify(event));
    },
    trace: (event) => trace("provider", event),
    closed: (code) => {
      if (!open) return;
      open = false;
      trace("relay", `provider closed${code ? ` ${code}` : ""}`);
      if (code && app.readyState === WebSocket.OPEN) app.send(JSON.stringify({ type: "error", error: { code, message: `${provider}: ${code}` } }));
      app.close();
    },
  });
  app.on("message", (data) => {
    let event: AppEvent;
    try {
      event = JSON.parse(String(data)) as AppEvent;
    } catch {
      return;
    }
    if (event.type !== "input_audio_buffer.append") trace("app", appLabel(event));
    try {
      adapter.fromApp(event);
    } catch (error) {
      console.error("voice relay", provider, error);
    }
  });
  app.on("close", () => {
    open = false;
    trace("relay", "app closed");
    endCallTrace(call);
    adapter.close();
  });
  app.on("error", () => app.close());
}

/** Events to the app that come in streams; the timeline leaves them out. */
const QUIET_TO_APP = new Set(["response.output_audio.delta", "response.output_audio_transcript.delta"]);

/** The type of an app event, with the kind of item or the respond flag (no content). */
function appLabel(event: AppEvent): string {
  if (event.type !== "conversation.item.create") return event.type;
  const item = (event.item ?? {}) as { type?: string };
  return `${event.type} ${item.type ?? "?"}${event.respond === false ? " silent" : ""}`;
}

// ---------------------------------------------------------------- audio helpers

/** Loudness of a PCM16 chunk (0..1, RMS). */
export function rms(pcm: Buffer): number {
  let sum = 0;
  const n = Math.floor(pcm.length / 2);
  if (n === 0) return 0;
  for (let i = 0; i < n; i++) {
    const v = pcm.readInt16LE(i * 2) / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / n);
}

/** Simple speech detector on PCM16 chunks: start after `startMs` of speech, end after `endMs` of quiet. */
export class SpeechDetector {
  private speaking = false;
  private loudMs = 0;
  private quietMs = 0;
  constructor(
    private readonly rate: number,
    private readonly threshold: number,
    private readonly startMs: number,
    private readonly endMs: number,
  ) {}
  /** Returns "start", "end" or null. */
  push(pcm: Buffer): "start" | "end" | null {
    const ms = (pcm.length / 2 / this.rate) * 1000;
    const loud = rms(pcm) > this.threshold;
    if (loud) {
      this.loudMs += ms;
      this.quietMs = 0;
    } else {
      this.quietMs += ms;
      if (!this.speaking) this.loudMs = 0;
    }
    if (!this.speaking && this.loudMs >= this.startMs) {
      this.speaking = true;
      return "start";
    }
    if (this.speaking && this.quietMs >= this.endMs) {
      this.speaking = false;
      this.loudMs = 0;
      return "end";
    }
    return null;
  }
  get active(): boolean {
    return this.speaking;
  }
}

/** A simple goodbye, to end the call after the voice's answer (GPT-Live has no end-call tool). */
export const GOODBYE = /\b(tschüss|tschüs|ciao|servus|bis (dann|später|bald|morgen)|auf wiederhören|das wars|das war's|das war es|bye|goodbye|that's all|talk (to you )?later)\b/i;

// ---------------------------------------------------------------- GPT-Live

const LIVE_URL = "wss://api.openai.com/v1/live/sessions";

/**
 * OpenAI GPT-Live (gpt-live-1.1) with client delegation: when GPT-Live needs help it hands
 * over (session.delegation.created, without text); the adapter takes what the user just said
 * and passes it to the app as the voice tool `delegate`, which the bridge routes to the agent
 * (task, steer, status, cancel, decision). Reports of the agent come back as commentary
 * (spoken) or thinking (silent). GPT-Live has no events for speech start/end or turn end, so
 * the adapter detects them from the audio itself (docs: voice-server-controls).
 */
export function gptLiveAdapter(model: string): AdapterFactory {
  return (ctx) => {
    let upstream: WebSocket | null = null;
    let started = false;
    let closedByApp = false;
    const pending: string[] = [];
    // User side.
    const userSpeech = new SpeechDetector(24000, 0.02, 120, 700);
    let userText = "";
    let userTextSinceDelegation = "";
    // Voice side: GPT-Live streams audio continuously (also silence).
    let turn = 0;
    let inTurn = false;
    let quietOutMs = 0;
    let outText = "";
    let dropOutput = false;
    let delegation: string | null = null;
    let goodbye = false;
    // Small talk the voice already answered is not part of a later task.
    let answeredSinceUser = false;

    const send = (event: object) => {
      const data = JSON.stringify(event);
      if (upstream?.readyState === WebSocket.OPEN && started) upstream.send(data);
      else pending.push(data);
    };

    const endTurn = () => {
      if (!inTurn) return;
      inTurn = false;
      const text = outText.trim();
      outText = "";
      answeredSinceUser = true;
      ctx.emit({ type: "response.output_audio_transcript.done", item_id: `live_${turn}`, transcript: text });
      ctx.emit({ type: "response.done" });
      if (goodbye) {
        goodbye = false;
        ctx.emit({ type: "response.function_call_arguments.done", call_id: `bye_${turn}`, name: "end_call", arguments: "{}" });
      }
    };

    const userTurnDone = () => {
      // Transcript fragments trail the audio a little.
      setTimeout(() => {
        const text = userText.trim();
        userText = "";
        if (!text) return;
        ctx.emit({ type: "conversation.item.input_audio_transcription.completed", transcript: text });
        if (GOODBYE.test(text)) goodbye = true;
      }, 600);
    };

    let config: { instructions?: string; voice?: string; speed?: number; language?: string } = {};
    let quietTimer: NodeJS.Timeout | null = null;
    const connect = (session: { instructions?: string; voice?: string; speed?: number; language?: string }, greeting?: string) => {
      const pace = typeof session.speed === "number" && Math.abs(session.speed - 1) > 0.04
        ? session.speed > 1 ? " Speak a little faster than usual." : " Speak a little slower than usual."
        : "";
      const instructions = ctx.preview
        ? "You are a voice sample. As your greeting, say exactly the given text, word for word, and then nothing more."
        : `${session.instructions ?? ""}\n\nBehind the scenes: when something needs doing, checking or looking up, or the user asks how far you are, wants to add something, stop the work, or answers a permission question, hand it over (delegate). What comes back as commentary is your own work: say it as yourself, briefly, in the language of the conversation.${pace}`;
      upstream = new WebSocket(LIVE_URL, { headers: { Authorization: `Bearer ${ctx.key}` } });
      upstream.on("open", () =>
        upstream!.send(JSON.stringify({
          type: "session.start",
          event_id: "start",
          session: {
            model,
            instructions,
            audio: { format: { type: "audio/pcm", rate: 24000 }, output: { voice: session.voice ?? "juni" } },
            delegation: { type: "client" },
            // A voice sample speaks first, without anyone talking: the documented greeting.
            ...(greeting
              ? { input: [{ type: "message", role: "developer", content: [{ type: "input_text", text: `Greet now with exactly this text, word for word, and say nothing after it: "${greeting}"` }] }] }
              : {}),
          },
        })),
      );
      upstream.on("message", (data) => onUpstream(JSON.parse(String(data)) as { type: string; [key: string]: any }));
      upstream.on("unexpected-response", (_req, res) => ctx.closed(res.statusCode === 401 ? "provider_invalid" : res.statusCode === 429 ? "provider_quota" : "provider_error"));
      upstream.on("error", () => ctx.closed("provider_unreachable"));
      upstream.on("close", () => ctx.closed(closedByApp ? null : "provider_closed"));
    };

    const onUpstream = (e: { type: string; [key: string]: any }) => {
      if (e.type !== "session.output_transcript.delta" && e.type !== "session.input_transcript.delta") ctx.trace(e.type);
      switch (e.type) {
        case "session.started":
          started = true;
          for (const data of pending.splice(0)) upstream!.send(data);
          if (ctx.preview) {
            // Nobody talks in a sample: a quiet microphone keeps the session going.
            const quiet = Buffer.alloc(4800).toString("base64");
            quietTimer = setInterval(() => upstream?.readyState === WebSocket.OPEN && upstream.send(JSON.stringify({ type: "session.input_audio.append", audio: quiet })), 100);
          } else ctx.emit({ type: "session.updated" });
          break;
        case "session.output_audio.delta": {
          const pcm = Buffer.from(String(e.delta ?? ""), "base64");
          const loud = rms(pcm) > 0.01;
          const ms = (pcm.length / 2 / 24000) * 1000;
          if (loud) {
            quietOutMs = 0;
            if (!inTurn) {
              inTurn = true;
              turn++;
              dropOutput = false;
              ctx.emit({ type: "response.created" });
            }
          } else if (inTurn) {
            quietOutMs += ms;
            if (quietOutMs > 900) endTurn();
          }
          // Silence between turns is not sent to the app.
          if (inTurn && !dropOutput) ctx.emit({ type: "response.output_audio.delta", item_id: `live_${turn}`, delta: e.delta });
          break;
        }
        case "session.output_transcript.delta":
          if (dropOutput) break;
          outText += String(e.delta ?? "");
          ctx.emit({ type: "response.output_audio_transcript.delta", item_id: `live_${turn}`, delta: e.delta });
          break;
        case "session.input_transcript.delta":
          userText += String(e.delta ?? "");
          userTextSinceDelegation += String(e.delta ?? "");
          break;
        case "session.delegation.created": {
          const id = String(e.delegation?.id ?? "");
          if (!id) break;
          // No automatic "one moment" from GPT-Live: the voice already confirms briefly.
          send({ type: "session.thinking.append", delegation_id: id, content: "" });
          // What the user asked for; the transcript of the last words trails a little.
          setTimeout(() => {
            const text = userTextSinceDelegation.trim();
            userTextSinceDelegation = "";
            delegation = id;
            ctx.emit({ type: "response.function_call_arguments.done", call_id: id, name: "delegate", arguments: JSON.stringify({ text }) });
          }, 700);
          break;
        }
        case "session.closed":
          ctx.closed(closedByApp ? null : `provider_${String(e.reason ?? "closed")}`);
          break;
        case "error": {
          const code = String(e.error?.code ?? "error");
          ctx.emit({ type: "error", error: { code, message: String(e.error?.message ?? "") } });
          break;
        }
      }
    };

    return {
      fromApp(event) {
        switch (event.type) {
          case "session.update":
            config = (event.session ?? {}) as Record<string, any>;
            // A sample connects once it knows its sentence (below); a call right away.
            if (ctx.preview) ctx.emit({ type: "session.updated" });
            else if (!upstream) connect(config);
            break;
          case "input_audio_buffer.append": {
            const audio = String(event.audio ?? "");
            send({ type: "session.input_audio.append", audio });
            const change = userSpeech.push(Buffer.from(audio, "base64"));
            if (change === "start") {
              if (answeredSinceUser) {
                answeredSinceUser = false;
                userTextSinceDelegation = "";
              }
              // Barge-in: the app stops playing; what is still coming of the old answer is dropped.
              if (inTurn) {
                dropOutput = true;
                endTurn();
              }
              ctx.emit({ type: "input_audio_buffer.speech_started" });
            } else if (change === "end") {
              ctx.emit({ type: "input_audio_buffer.speech_stopped" });
              userTurnDone();
            }
            break;
          }
          case "conversation.item.create": {
            const item = (event.item ?? {}) as { type?: string; call_id?: string; output?: string; content?: Array<{ text?: string }> };
            if (item.type === "function_call_output") {
              // Answer of the bridge to `delegate`: a decision or status is said, a started task is silent.
              let output: { ok?: boolean; note?: string; error?: string; status?: string; say?: string } = {};
              try {
                output = JSON.parse(item.output ?? "{}");
              } catch {
                // keep empty
              }
              if (!item.call_id || item.call_id.startsWith("bye_")) break;
              const say = output.say ?? (output.ok === false ? output.error : output.status === "queued" ? output.note : null);
              if (say) send({ type: "session.commentary.append", delegation_id: item.call_id, content: say.slice(0, 1500) });
              else send({ type: "session.thinking.append", delegation_id: item.call_id, content: (output.note ?? "Started working on it.").slice(0, 1500) });
            } else if (item.type === "message") {
              const text = (item.content ?? []).map((c) => c.text ?? "").join("").trim();
              if (!text) break;
              if (ctx.preview) {
                if (!upstream) connect(config, text);
              } else {
                // A report of the agent (bridge). The app marks whether the voice should speak about
                // it (`respond`, relay only): spoken as commentary, else silent context.
                const content = text.replace(/^\[Work\]\s*/, "").slice(0, 1500);
                if (event.respond === false) send({ type: "session.thinking.append", delegation_id: delegation, content });
                else send({ type: "session.commentary.append", delegation_id: delegation, content });
              }
            }
            break;
          }
          // Answers are driven by GPT-Live itself; cancel/truncate have no counterpart.
          case "response.create":
          case "response.cancel":
          case "conversation.item.truncate":
          case "response.nudge":
            break;
        }
      },
      close() {
        closedByApp = true;
        if (quietTimer) clearInterval(quietTimer);
        if (upstream?.readyState === WebSocket.OPEN) {
          upstream.send(JSON.stringify({ type: "session.close" }));
          setTimeout(() => upstream?.close(), 500);
        } else upstream?.close();
      },
    };
  };
}

// ---------------------------------------------------------------- Gemini Live

const GEMINI_URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/** 24 kHz PCM16 → 16 kHz PCM16 (Gemini's input rate), linear interpolation. */
export function to16k(pcm: Buffer): Buffer {
  const n = Math.floor(pcm.length / 2);
  const out = Buffer.alloc(Math.floor((n * 2) / 3) * 2);
  for (let i = 0; i < out.length / 2; i++) {
    const pos = i * 1.5;
    const a = Math.floor(pos);
    const b = Math.min(n - 1, a + 1);
    const f = pos - a;
    out.writeInt16LE(Math.round(pcm.readInt16LE(a * 2) * (1 - f) + pcm.readInt16LE(b * 2) * f), i * 2);
  }
  return out;
}

/**
 * Google Gemini Live (BidiGenerateContent): the voice's tools as function calls, speech and
 * turn events from Gemini itself. Connections last about ten minutes: on goAway the adapter
 * continues on a new connection with the session's resumption handle.
 */
export function geminiAdapter(model: string): AdapterFactory {
  return (ctx) => {
    let upstream: WebSocket | null = null;
    let ready = false;
    let closedByApp = false;
    let setup: object | null = null;
    let resumeHandle: string | null = null;
    const pending: string[] = [];
    let turn = 0;
    let inTurn = false;
    let outText = "";
    let inText = "";
    const callNames = new Map<string, string>();

    const send = (msg: object) => {
      const data = JSON.stringify(msg);
      if (upstream?.readyState === WebSocket.OPEN && ready) upstream.send(data);
      else pending.push(data);
    };
    const userDone = () => {
      const text = inText.trim();
      inText = "";
      if (text) ctx.emit({ type: "conversation.item.input_audio_transcription.completed", transcript: text });
    };
    const endTurn = () => {
      if (!inTurn) return;
      inTurn = false;
      ctx.emit({ type: "response.output_audio_transcript.done", item_id: `gem_${turn}`, transcript: outText.trim() });
      outText = "";
      ctx.emit({ type: "response.done" });
    };

    const open = () => {
      ready = false;
      const ws = new WebSocket(`${GEMINI_URL}?key=${encodeURIComponent(ctx.key)}`);
      upstream = ws;
      ws.on("open", () => ws.send(JSON.stringify({ setup: { ...setup, ...(resumeHandle ? { sessionResumption: { handle: resumeHandle } } : { sessionResumption: {} }) } })));
      ws.on("message", (data) => onUpstream(JSON.parse(String(data)) as Record<string, any>));
      ws.on("unexpected-response", (_req, res) => ctx.closed(res.statusCode === 401 || res.statusCode === 403 ? "provider_invalid" : res.statusCode === 429 ? "provider_quota" : "provider_error"));
      ws.on("error", () => ws === upstream && ctx.closed("provider_unreachable"));
      ws.on("close", (code, reason) => {
        if (ws !== upstream || closedByApp) return;
        // A refusal of the setup comes as a close with a reason.
        ctx.closed(/api key|permission|unauth/i.test(String(reason)) ? "provider_invalid" : code === 1011 ? "provider_error" : "provider_closed");
      });
    };

    const onUpstream = (m: Record<string, any>) => {
      ctx.trace(geminiLabel(m));
      if (m.setupComplete) {
        const first = !ready && !resumeHandle;
        ready = true;
        for (const data of pending.splice(0)) upstream!.send(data);
        if (first || !ctx.preview) ctx.emit({ type: "session.updated" });
        return;
      }
      if (m.sessionResumptionUpdate?.newHandle) resumeHandle = String(m.sessionResumptionUpdate.newHandle);
      if (m.goAway) {
        // The connection ends soon: continue the same session on a new one.
        const old = upstream;
        open();
        setTimeout(() => old?.close(), 1000);
        return;
      }
      if (m.voiceActivity?.type === "ACTIVITY_START" || m.voiceActivity?.voiceActivityType === "ACTIVITY_START") ctx.emit({ type: "input_audio_buffer.speech_started" });
      if (m.voiceActivity?.type === "ACTIVITY_END" || m.voiceActivity?.voiceActivityType === "ACTIVITY_END") ctx.emit({ type: "input_audio_buffer.speech_stopped" });
      const sc = m.serverContent;
      if (sc) {
        if (sc.inputTranscription?.text) inText += String(sc.inputTranscription.text);
        if (sc.interrupted) {
          // Barge-in: the app stops what it still plays.
          endTurn();
          ctx.emit({ type: "input_audio_buffer.speech_started" });
        }
        for (const part of sc.modelTurn?.parts ?? []) {
          if (!part.inlineData?.data) continue;
          if (!inTurn) {
            inTurn = true;
            turn++;
            userDone();
            ctx.emit({ type: "response.created" });
          }
          ctx.emit({ type: "response.output_audio.delta", item_id: `gem_${turn}`, delta: part.inlineData.data });
        }
        if (sc.outputTranscription?.text) {
          outText += String(sc.outputTranscription.text);
          ctx.emit({ type: "response.output_audio_transcript.delta", item_id: `gem_${turn}`, delta: sc.outputTranscription.text });
        }
        if (sc.turnComplete) {
          userDone();
          endTurn();
        }
      }
      for (const call of m.toolCall?.functionCalls ?? []) {
        const id = String(call.id ?? `${call.name}_${Date.now()}`);
        callNames.set(id, String(call.name));
        userDone();
        ctx.emit({ type: "response.function_call_arguments.done", call_id: id, name: call.name, arguments: JSON.stringify(call.args ?? {}) });
      }
    };

    return {
      fromApp(event) {
        switch (event.type) {
          case "session.update": {
            const session = (event.session ?? {}) as { instructions?: string; voice?: string; speed?: number; language?: string; tools?: Array<{ name: string; description: string; parameters: unknown }> };
            const pace = typeof session.speed === "number" && Math.abs(session.speed - 1) > 0.04
              ? session.speed > 1 ? " Speak a little faster than usual." : " Speak a little slower than usual."
              : "";
            const instructions = ctx.preview
              ? "You are a voice sample. Read the user's next message aloud exactly as written, word for word. Say nothing else."
              : `${session.instructions ?? ""}${pace}`;
            setup = {
              model: `models/${model}`,
              generationConfig: {
                responseModalities: ["AUDIO"],
                speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: session.voice ?? "Kore" } }, languageCode: session.language ?? "de" },
              },
              systemInstruction: { parts: [{ text: instructions }] },
              ...(ctx.preview ? {} : { tools: [{ functionDeclarations: (session.tools ?? []).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) }] }),
              inputAudioTranscription: {},
              outputAudioTranscription: {},
              contextWindowCompression: { slidingWindow: {} },
            };
            if (!upstream) open();
            break;
          }
          case "input_audio_buffer.append":
            if (ctx.preview) break;
            send({ realtimeInput: { audio: { data: to16k(Buffer.from(String(event.audio ?? ""), "base64")).toString("base64"), mimeType: "audio/pcm;rate=16000" } } });
            break;
          case "conversation.item.create": {
            const item = (event.item ?? {}) as { type?: string; call_id?: string; output?: string; content?: Array<{ text?: string }> };
            if (item.type === "function_call_output" && item.call_id) {
              let response: unknown = {};
              try {
                response = JSON.parse(item.output ?? "{}");
              } catch {
                response = { output: item.output };
              }
              send({ toolResponse: { functionResponses: [{ id: item.call_id, name: callNames.get(item.call_id) ?? "", response }] } });
            } else if (item.type === "message") {
              const text = (item.content ?? []).map((c) => c.text ?? "").join("").trim();
              // Spoken about (turn complete) unless the app marks it as context only.
              if (text) send({ clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: event.respond !== false } });
            }
            break;
          }
          case "response.nudge":
            // The voice stayed silent after a result (app, docs/voice.md "Nudge"): ask it once more.
            send({ clientContent: { turns: [{ role: "user", parts: [{ text: NUDGE }] }], turnComplete: true } });
            break;
        }
      },
      close() {
        closedByApp = true;
        upstream?.close();
      },
    };
  };
}

/** What the voice is told when it stayed silent after the agent's result. */
export const NUDGE = "[Work] The result above is ready and the user is waiting. Tell them now, briefly, as yourself.";

/** The adapter for a relayed provider; null for providers the app reaches directly. */
export function adapterFor(provider: VoiceProvider): AdapterFactory | null {
  if (provider === "openai-live") return gptLiveAdapter(PROVIDERS[provider].model);
  if (provider === "gemini") return geminiAdapter(PROVIDERS[provider].model);
  return null;
}
