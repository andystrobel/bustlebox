// Voice sample in the agent settings ("Listen", docs/voice.md "Voices"): one sentence spoken
// with the chosen voice and speed, over the same realtime connection a call uses, so it
// sounds exactly like a call. No microphone, nothing recorded.
import type { VoiceChoice, VoiceProvider } from "@server/protocol.ts";
import { api, voiceSocketUrl } from "@/lib/api";
import { fromBase64 } from "@/lib/voice-call";

const RATE = 24000;
/** Gives up when the provider does not answer in time. */
const TIMEOUT_MS = 20_000;

export interface PreviewPlayback {
  /** Resolves when the sample has been played (or was stopped); rejects with an error code. */
  done: Promise<void>;
  stop(): void;
}

export function playVoicePreview(agentId: string, input: { provider?: VoiceProvider; voice?: VoiceChoice }): PreviewPlayback {
  let ws: WebSocket | null = null;
  let ctx: AudioContext | null = null;
  let finished = false;
  let timer = 0;
  let resolveDone!: () => void;
  let rejectDone!: (error: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const cleanUp = () => {
    finished = true;
    window.clearTimeout(timer);
    if (ws && ws.readyState <= WebSocket.OPEN) ws.close();
    void ctx?.close().catch(() => undefined);
  };
  const fail = (code: string) => {
    if (finished) return;
    cleanUp();
    rejectDone(new Error(code));
  };
  const stop = () => {
    if (finished) return;
    cleanUp();
    resolveDone();
  };

  void (async () => {
    // The AudioContext first, still inside the click: browsers only let it play after a gesture.
    ctx = new AudioContext({ sampleRate: RATE });
    if (ctx.state === "suspended") await ctx.resume().catch(() => undefined);
    let preview;
    try {
      preview = await api.voicePreview(agentId, input);
    } catch (error) {
      return fail((error as Error).message || "provider_error");
    }
    if (finished) return;
    timer = window.setTimeout(() => fail("provider_unreachable"), TIMEOUT_MS);
    let nextTime = 0;
    let lastEnd: AudioBufferSourceNode | null = null;
    const socket = new WebSocket(await voiceSocketUrl(preview.connection.url), preview.connection.protocols);
    ws = socket;
    socket.onopen = () => socket.send(JSON.stringify(preview.config));
    socket.onerror = () => fail("provider_unreachable");
    socket.onclose = () => !finished && lastEnd === null && fail("provider_unreachable");
    socket.onmessage = (event) => {
      const e = JSON.parse(String(event.data)) as { type: string; delta?: string; error?: { code?: string } };
      switch (e.type) {
        case "session.updated":
          socket.send(JSON.stringify({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: preview.text }] } }));
          socket.send(JSON.stringify({ type: "response.create" }));
          break;
        case "response.output_audio.delta":
        case "response.audio.delta": {
          if (!ctx || !e.delta) break;
          const pcm = new Int16Array(fromBase64(e.delta));
          const buffer = ctx.createBuffer(1, pcm.length, RATE);
          const data = buffer.getChannelData(0);
          for (let i = 0; i < pcm.length; i++) data[i] = pcm[i]! / 0x8000;
          const source = ctx.createBufferSource();
          source.buffer = buffer;
          source.connect(ctx.destination);
          const at = Math.max(ctx.currentTime + 0.05, nextTime);
          source.start(at);
          nextTime = at + buffer.duration;
          lastEnd = source;
          break;
        }
        case "response.done": {
          // Everything has arrived; finish once the last piece has played.
          window.clearTimeout(timer);
          socket.close();
          if (!lastEnd) return fail("provider_error");
          lastEnd.onended = () => stop();
          break;
        }
        case "error":
          fail(String(e.error?.code ?? "provider_error"));
          break;
      }
    };
  })();

  return { done, stop };
}
