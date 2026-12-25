// Realtime speech providers behind voice mode (docs/voice.md, "Architecture").
// Both speak the OpenAI Realtime event protocol over a WebSocket; this module hides the
// differences: endpoints, models, voices, how a short-lived token is minted and how the
// browser authenticates with it. The API key is used here, on the hub, and nowhere else.
import type { Agent, Project, VoiceChoice, VoiceKeyProvider, VoiceProvider } from "./protocol.ts";

export type { VoiceChoice };

type ProjectInfo = Pick<Project, "title" | "instructions">;

/** What the app needs to open the call itself (straight to the provider, no hub in between). */
export interface RealtimeConnection {
  provider: VoiceProvider;
  model: string;
  /** WebSocket URL of the provider. */
  url: string;
  /** WebSocket subprotocols; they carry the short-lived token. */
  protocols: string[];
  /** When the token expires (ms). A call that is already open keeps running. */
  expiresAt: number;
}

/** Why minting a token failed, in the words of the key check (settings show the same texts). */
export class RealtimeError extends Error {
  constructor(
    readonly reason: "invalid" | "quota" | "unreachable" | "error",
    readonly status?: number,
  ) {
    super(`realtime provider failed: ${reason}${status ? ` (${status})` : ""}`);
  }
}

/** How the app reaches a provider directly, with a short-lived token. */
interface DirectAccess {
  secretsUrl: string;
  url: (model: string) => string;
  protocols: (token: string) => string[];
  mintBody: (seconds: number, model: string) => unknown;
}

interface ProviderSpec {
  /** Whose API key it uses (Keychain account). */
  key: VoiceKeyProvider;
  model: string;
  voices: string[];
  /** Label per voice (e.g. its language), for grouping in the settings. */
  groups?: Record<string, string>;
  /** Voices new agents get, in turn, so they do not all sound the same. */
  defaultVoices: string[];
  /** Per app language (ui_language), when the provider's voices each belong to one language. */
  defaultVoicesByLanguage?: Record<string, string[]>;
  speed: { min: number; max: number };
  /** Direct with a short-lived token; null = through the hub (server/src/voice-relay.ts). */
  direct: DirectAccess | null;
}

/** GPT-Live voices and their language as a BCP 47 tag; the app shows the name in its language (developers.openai.com/api/docs/guides/live-conversations). "en-US-southern" = US Southern English. */
export const LIVE_VOICES: Record<string, string> = {
  juni: "de", nuri: "de", flitz: "de",
  marin: "en", gleam: "en-US", meridian: "en-US",
  halo: "en-GB", vesper: "en-GB",
  pearl: "en-AU", quartz: "en-AU", ripple: "en-AU",
  willow: "en-IE", stone: "en-IE",
  delta: "en-US-southern", cinder: "en-US-southern", beacon: "en-PH",
  calandria: "es-AR", compas: "es-AR", hornero: "es-AR",
  luciernaga: "es-MX", destello: "es-MX",
  bossa: "pt-BR", tempo: "pt-BR",
  brise: "fr", sillage: "fr",
  nira: "hi", harema: "ja", shida: "ja", noeul: "ko",
};

/** Gemini prebuilt voices (ai.google.dev/gemini-api/docs/speech-generation); each speaks every supported language. */
export const GEMINI_VOICES = [
  "Kore", "Puck", "Charon", "Aoede", "Fenrir", "Leda", "Orus", "Zephyr", "Callirrhoe", "Autonoe",
  "Enceladus", "Iapetus", "Umbriel", "Algieba", "Despina", "Erinome", "Algenib", "Rasalgethi", "Laomedeia", "Achernar",
  "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Achird", "Zubenelgenubi", "Vindemiatrix", "Sadachbia", "Sadaltager", "Sulafat",
];

export const PROVIDERS: Record<VoiceProvider, ProviderSpec> = {
  openai: {
    key: "openai",
    model: "gpt-realtime-2.1",
    // Recommended: marin, cedar (most natural).
    voices: ["marin", "cedar", "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"],
    defaultVoices: ["marin", "cedar", "coral", "ash", "sage", "verse"],
    speed: { min: 0.25, max: 1.5 },
    direct: {
      secretsUrl: "https://api.openai.com/v1/realtime/client_secrets",
      url: (model) => `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`,
      protocols: (token) => ["realtime", `openai-insecure-api-key.${token}`],
      mintBody: (seconds, model) => ({
        expires_after: { anchor: "created_at", seconds },
        session: { type: "realtime", model },
      }),
    },
  },
  xai: {
    key: "xai",
    model: "grok-voice-latest",
    voices: ["eve", "ara", "rex", "sal", "leo"],
    defaultVoices: ["eve", "rex", "ara", "leo", "sal"],
    speed: { min: 0.7, max: 1.5 },
    direct: {
      secretsUrl: "https://api.x.ai/v1/realtime/client_secrets",
      url: (model) => `wss://api.x.ai/v1/realtime?model=${encodeURIComponent(model)}`,
      protocols: (token) => [`xai-client-secret.${token}`],
      mintBody: (seconds) => ({ expires_after: { seconds } }),
    },
  },
  // OpenAI GPT-Live: no short-lived browser tokens; the hub holds the connection.
  "openai-live": {
    key: "openai",
    model: "gpt-live-1.1",
    voices: Object.keys(LIVE_VOICES),
    groups: LIVE_VOICES,
    defaultVoices: ["marin", "gleam", "halo", "meridian"],
    defaultVoicesByLanguage: { de: ["juni", "nuri"], fr: ["brise", "sillage"], es: ["luciernaga", "destello"], pt: ["bossa", "tempo"], ja: ["harema", "shida"], ko: ["noeul"], hi: ["nira"] },
    // No speed setting in GPT-Live; the instructions ask for the pace instead.
    speed: { min: 0.8, max: 1.25 },
    direct: null,
  },
  gemini: {
    key: "gemini",
    model: "gemini-4-live",
    voices: GEMINI_VOICES,
    defaultVoices: ["Kore", "Puck", "Aoede", "Charon", "Leda", "Orus"],
    // No speed setting in Gemini Live; the instructions ask for the pace instead.
    speed: { min: 0.8, max: 1.25 },
    direct: null,
  },
};

/** Through the hub (no direct token for the app). */
export function isRelayed(provider: VoiceProvider): boolean {
  return PROVIDERS[provider].direct === null;
}

/** How long a token may be used to open a call. Short on purpose: it is only needed to connect. */
export const TOKEN_SECONDS = 60;

/** Mints a short-lived token with the provider. */
export async function mintConnection(
  provider: VoiceProvider,
  key: string,
  options: { seconds?: number; fetchImpl?: typeof fetch } = {},
): Promise<RealtimeConnection> {
  const spec = PROVIDERS[provider];
  const direct = spec.direct;
  if (!direct) throw new RealtimeError("error");
  const seconds = options.seconds ?? TOKEN_SECONDS;
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(direct.secretsUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(direct.mintBody(seconds, spec.model)),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new RealtimeError("unreachable");
  }
  const status = response.status;
  if (status === 400 || status === 401 || status === 403) throw new RealtimeError("invalid", status);
  if (status === 402 || status === 429) throw new RealtimeError("quota", status);
  if (!response.ok) throw new RealtimeError("error", status);
  const body = (await response.json().catch(() => null)) as
    | { value?: string; expires_at?: number; client_secret?: { value?: string; expires_at?: number } }
    | null;
  const value = body?.value ?? body?.client_secret?.value;
  const expiresAt = body?.expires_at ?? body?.client_secret?.expires_at;
  if (!value) throw new RealtimeError("error", status);
  return {
    provider,
    model: spec.model,
    url: direct.url(spec.model),
    protocols: direct.protocols(value),
    expiresAt: expiresAt ? expiresAt * 1000 : Date.now() + seconds * 1000,
  };
}

/**
 * The voice and speed to use, clamped to what the provider offers. Without a (valid) choice the
 * voice comes from `seed` (the agent's id), so agents without a stored voice still differ.
 */
export function voiceFor(provider: VoiceProvider, choice?: Partial<VoiceChoice> | null, seed = "", language = "en"): VoiceChoice {
  const spec = PROVIDERS[provider];
  const pool = defaultVoices(provider, language);
  const voice = choice?.voice && spec.voices.includes(choice.voice) ? choice.voice : pool[hash(seed) % pool.length]!;
  const speed = Math.min(spec.speed.max, Math.max(spec.speed.min, choice?.speed ?? 1));
  return { voice, speed: Math.round(speed * 100) / 100 };
}

/** Voices for a new agent: per provider the default voice the fewest agents use yet. */
export function voicesForNewAgent(agents: Array<Pick<Agent, "id" | "voices">>, language = "en"): Partial<Record<VoiceProvider, VoiceChoice>> {
  const result: Partial<Record<VoiceProvider, VoiceChoice>> = {};
  for (const provider of Object.keys(PROVIDERS) as VoiceProvider[]) {
    const used = new Map<string, number>();
    for (const agent of agents) {
      const voice = voiceFor(provider, agent.voices[provider], agent.id, language).voice;
      used.set(voice, (used.get(voice) ?? 0) + 1);
    }
    const pool = defaultVoices(provider, language);
    const voice = pool.reduce((best, v) => ((used.get(v) ?? 0) < (used.get(best) ?? 0) ? v : best), pool[0]!);
    result[provider] = { voice, speed: 1 };
  }
  return result;
}

/** Default voices of a provider for the app language (e.g. "de" or "en-US" → "de" / "en"). */
export function defaultVoices(provider: VoiceProvider, language: string): string[] {
  const spec = PROVIDERS[provider];
  return spec.defaultVoicesByLanguage?.[language.slice(0, 2).toLowerCase()] ?? spec.defaultVoices;
}

/** The agent's voices with an entry for every provider; null when nothing is missing. */
export function withAllVoices(agent: Pick<Agent, "id" | "voices">, language = "en"): Agent["voices"] | null {
  const missing = (Object.keys(PROVIDERS) as VoiceProvider[]).filter((p) => !agent.voices[p]);
  if (missing.length === 0) return null;
  const voices = { ...agent.voices };
  for (const provider of missing) voices[provider] = voiceFor(provider, null, agent.id, language);
  return voices;
}

/** Whether a stored choice is valid for the provider (API input). */
export function isValidVoice(provider: VoiceProvider, choice: VoiceChoice): boolean {
  const spec = PROVIDERS[provider];
  return spec.voices.includes(choice.voice) && choice.speed >= spec.speed.min && choice.speed <= spec.speed.max;
}

function hash(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0;
  return h;
}

/** Sentence of the voice sample in the agent settings. */
export function previewSentence(agentName: string, language: string): string {
  return language.startsWith("de")
    ? `Hallo, ich bin ${agentName}. So klinge ich, wenn wir miteinander telefonieren.`
    : `Hi, I'm ${agentName}. This is how I sound when we talk on a call.`;
}

/** Instructions for the voice sample: read the next message aloud, nothing else. */
export const PREVIEW_INSTRUCTIONS =
  "You are a voice sample. Read the text of the user's next message aloud exactly as written, word for word, in a warm, natural tone. Say nothing else, add nothing, ask nothing.";

/**
 * Tools of the voice (the "speaker"). It never does work itself; it hands work to the
 * agent (the "worker") in the agent's real session. The hub carries them out (bridge).
 */
export const VOICE_TOOLS = [
  {
    type: "function",
    name: "give_task",
    description:
      "Do real work in your work session (files, code, tools, research, your memory and your instructions). Use it for everything that needs doing, checking or looking up, and whenever the user wants you to remember something or to change how you work or talk from now on. Pass the user's request as they said it, short; add nothing they did not ask for (no extra details, sources or formats): every addition makes the work slower. Returns at once; the result comes back later as a [Work] message.",
    parameters: {
      type: "object",
      properties: { task: { type: "string", description: "The user's request in their own words, as short as they said it; only resolve references (\"there\", \"that file\") from the conversation." } },
      required: ["task"],
    },
  },
  {
    type: "function",
    name: "steer",
    description: "Add something to the task the agent is working on right now (a correction, a detail, a priority). Only while it works.",
    parameters: {
      type: "object",
      properties: { message: { type: "string", description: "What the agent should take into account." } },
      required: ["message"],
    },
  },
  {
    type: "function",
    name: "get_status",
    description: "What you are doing in your work session right now: working or idle, the current step, the last result. Call it silently; talk about the answer as your own work.",
    parameters: { type: "object", properties: {}, required: [] },
  },
  {
    type: "function",
    name: "end_call",
    description:
      "Hang up. Only when the user clearly ends the call (says goodbye, \"das war's\", \"hat sich erledigt\", \"danke, tschüss\") and nothing is open. A single \"danke\" in the middle of a conversation is not the end; when unsure, do not hang up. Say a very short goodbye first, then call this.",
    parameters: { type: "object", properties: {}, required: [] },
  },
  {
    type: "function",
    name: "decide",
    description: "Pass on the user's spoken decision when the agent asked for permission to use a tool. Only after the user answered; never decide yourself.",
    parameters: {
      type: "object",
      properties: {
        decision: { type: "string", enum: ["allow", "deny"], description: "allow or deny, exactly as the user said" },
        id: { type: "string", description: "The id of the question from the agent's message" },
      },
      required: ["decision", "id"],
    },
  },
  {
    type: "function",
    name: "cancel_task",
    description: "Stop the agent's current work. Only when the user asks to stop or cancel.",
    parameters: { type: "object", properties: {}, required: [] },
  },
] as const;

/** Instructions for the voice: the agent's persona plus the rules of a spoken conversation. */
export function voiceInstructions(input: {
  agent: Agent;
  project: ProjectInfo;
  userName: string | null;
  language: string;
  summary: string | null;
  /** Earlier calls and the latest chat messages (`voiceHistory` in voice.ts); "" = none. */
  history?: string;
  terms?: string[];
}): string {
  const { agent, project, userName, summary } = input;
  const terms = recognitionTerms(input.terms ?? []);
  const german = (agent.responseLanguage ?? input.language).startsWith("de");
  const persona = agent.systemPrompt.trim().slice(0, 3000);
  return [
    `You are ${agent.name}, an AI agent, in a live voice call with ${userName ?? "the user"}. To the user you are simply ${agent.name}: the same one they write with in the chat.`,
    `How it works behind the scenes (never mention it): your hands are your work session. You do real work (files, code, tools, research, memory) by calling give_task; results come back as messages starting with [Work]. That is you working, not someone else: never speak of "the agent", "asking", "handing over", "checking with" or "it reported". Say "I", e.g. "Mach ich." and later "Fertig: …".`,
    persona ? `Your character and instructions (stay in this character):\n${persona}` : "",
    `Project of this call: "${project.title}".${project.instructions ? `\nProject instructions:\n${project.instructions.slice(0, 1500)}` : ""}`,
    summary ? `What happened in this project so far (summary):\n${summary.slice(0, 2500)}` : "",
    input.history ? `What you and the user said recently (earlier calls and the latest chat messages, oldest first):\n${input.history}` : "",
    // Providers without a recognition field (GPT-Live, Gemini) learn the words here (docs/voice.md, "Vocabulary").
    terms.length ? `Words the user uses (names and terms): ${terms.join(", ")}. When you hear something that sounds like one of them, it is that word; write and say it exactly like this.` : "",
    "How to work:",
    "- Everything that needs doing, checking or looking up: call give_task, say only a very short confirmation (\"Mach ich.\", \"Schau ich mir an.\"), then be quiet. The user sees that you are working; never fill the silence, never chat to bridge the wait.",
    "- You do have a memory and instructions that last beyond this call; your work session keeps them. When the user asks you to remember something, or to talk or work differently from now on (also in the chat), call give_task with exactly that request. Never say that you cannot remember or change it.",
    "- You remember earlier calls and the chat of this project: what is above, and your work session knows the whole history. When the user refers to something earlier that is not above, call give_task with the question (e.g. \"Was hatten wir gestern zu X besprochen?\"). Never say that you do not know what was said before, and never ask the user to send it again.",
    "- Messages starting with [Chat] are what the user just wrote or sent in the chat during the call. Your work session got it too and is already working on it; do not hand it over again with give_task. When the user says they sent you something, it is that message: wait for its [Work] result, or use steer to add what they say about it.",
    "- Questions and requests are about this call's project unless the user says otherwise. Keep the task as short as the user's words: \"Wie wird das Wetter morgen in Paris?\" stays exactly that; never turn it into a research brief.",
    "- Never invent results. Only say what a [Work] message says. If you do not know, use get_status or say so.",
    "- Never say a task is done (\"Erledigt.\", \"Fertig.\", \"Done.\") before its [Work] result arrived. When you hand something over, only confirm that you are on it.",
    "- Never explain or guess technical glitches (connection, audio, restarts). If the user says you stopped or were gone, say you are here and continue where you left off.",
    "- When the user adds to or corrects a running task, use steer. When they want it stopped, use cancel_task.",
    "- When the user asks how far you are, look it up with get_status without announcing it, then answer like someone in the middle of the work: \"Still on it, almost there.\" or \"I have the forecast open, one moment.\" (in the language of the conversation) Never say you are checking, waiting for a result, that something is running, or that you got nothing back yet.",
    "- [Work] messages are your own work: a question, a problem, the result. Say the essentials in one or two sentences, as yourself. Ask your questions to the user and pass the answer on: a permission question with decide, anything else with steer (while you work) or give_task.",
    "How to speak:",
    `- Speak ${german ? "German" : "the user's language"}${german ? " (informal \"du\")" : ""}, naturally, like on the phone.`,
    "- Be brief: answer in one or two short sentences, the answer first, no introductions, no small talk, no summaries of what the user said, no follow-up offers unless asked.",
    "- Never read out Markdown, tables, code, file paths or links; summarize them in plain words.",
    "- If the user interrupts you, stop and listen.",
    "- When the user clearly ends the call, say a short goodbye and call end_call. Not on a mere \"danke\" during the conversation.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The session.update the app sends right after connecting. */
export function sessionUpdate(provider: VoiceProvider, input: { instructions: string; voice: VoiceChoice; language: string; terms?: string[] }) {
  const format = { type: "audio/pcm", rate: 24000 };
  const lang = input.language.slice(0, 2);
  const terms = recognitionTerms(input.terms ?? []);
  if (isRelayed(provider)) {
    // Neutral form: the hub's adapter turns it into the provider's own setup (voice-relay.ts).
    return {
      type: "session.update",
      session: { instructions: input.instructions, voice: input.voice.voice, speed: input.voice.speed, language: lang, tools: VOICE_TOOLS },
    };
  }
  if (provider === "openai") {
    return {
      type: "session.update",
      session: {
        type: "realtime",
        instructions: input.instructions,
        output_modalities: ["audio"],
        audio: {
          input: {
            format,
            noise_reduction: { type: "near_field" },
            transcription: { model: "gpt-4o-mini-transcribe", language: lang, ...(terms.length ? { prompt: `Names: ${terms.join(", ")}.` } : {}) },
            turn_detection: { type: "server_vad", silence_duration_ms: 550, create_response: true, interrupt_response: true },
          },
          output: { format, voice: input.voice.voice, speed: input.voice.speed },
        },
        tools: VOICE_TOOLS,
        tool_choice: "auto",
      },
    };
  }
  return {
    type: "session.update",
    session: {
      instructions: input.instructions,
      voice: input.voice.voice,
      // Grok's default ends the turn after 500 ms of silence: a short pause to think cut the
      // user off mid-sentence. 0.85 is Grok's own default threshold, set so it stays put.
      turn_detection: { type: "server_vad", threshold: 0.85, silence_duration_ms: 800 },
      audio: {
        input: { format, transcription: { language_hint: lang, ...(terms.length ? { keyterms: terms } : {}) } },
        output: { format, speed: input.voice.speed },
      },
      tools: VOICE_TOOLS,
    },
  };
}

/** Terms for the speech recognition: unique, non-empty, within the providers' limits (100 × 50 chars). */
export function recognitionTerms(terms: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of terms) {
    const term = raw.trim();
    if (!term || term.length > 50 || seen.has(term.toLowerCase())) continue;
    seen.add(term.toLowerCase());
    out.push(term);
    if (out.length === 100) break;
  }
  return out;
}
