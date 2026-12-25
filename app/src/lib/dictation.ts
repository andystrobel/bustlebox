// Dictation in the composer (docs/voice.md, "Dictation"): speak instead of type, no call.
// With an OpenAI key on the hub the app records and the hub transcribes (names and terms
// come out right); without one the browser's own speech recognition does it (Safari, Chrome).
import { transcribe } from "@/lib/api";

export type DictationState = "idle" | "starting" | "recording" | "transcribing";

/** How dictation works here: through the hub, with the browser's recognition, or not at all. */
export function dictationMode(hubCanTranscribe: boolean): "hub" | "browser" | null {
  if (hubCanTranscribe && typeof MediaRecorder !== "undefined" && !!navigator.mediaDevices?.getUserMedia) return "hub";
  return speechRecognition() ? "browser" : null;
}

/** Whether this device has its own speech recognition (Settings → Voice, "System recognition"). */
export function systemDictationAvailable(): boolean {
  return !!speechRecognition();
}

type Recognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
};

function speechRecognition(): (new () => Recognition) | null {
  const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export interface DictationCallbacks {
  /** Text so far (browser recognition shows it while you speak); `final` once it is done. */
  onText(text: string, final: boolean): void;
  onState(state: DictationState): void;
  /** An error code: mic_denied, mic_unavailable, provider_*, no_speech, … */
  onError(code: string): void;
}

/** One dictation; `stop()` ends the recording and delivers the text. */
export class Dictation {
  private recorder: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private recognition: Recognition | null = null;
  private cancelled = false;

  constructor(
    private readonly mode: "hub" | "browser",
    private readonly input: { projectId: string; language: string },
    private readonly on: DictationCallbacks,
  ) {}

  async start(): Promise<void> {
    if (this.mode === "browser") return this.startBrowser();
    // Right away, so a second tap while the browser asks for the microphone does nothing.
    this.on.onState("starting");
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
    } catch (error) {
      this.on.onError((error as DOMException).name === "NotAllowedError" ? "mic_denied" : "mic_unavailable");
      return this.on.onState("idle");
    }
    // Cancelled while the browser asked for the microphone (e.g. the project was left).
    if (this.cancelled) {
      this.release();
      return this.on.onState("idle");
    }
    // Chrome and Firefox record WebM/Opus, Safari MP4/AAC.
    const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"].find((m) => MediaRecorder.isTypeSupported(m));
    const recorder = new MediaRecorder(this.stream, mime ? { mimeType: mime } : undefined);
    this.recorder = recorder;
    const chunks: Blob[] = [];
    recorder.ondataavailable = (event) => event.data.size > 0 && chunks.push(event.data);
    recorder.onstop = () => {
      this.release();
      if (this.cancelled) return this.on.onState("idle");
      const audio = new Blob(chunks, { type: (recorder.mimeType || mime || "audio/webm").split(";")[0] });
      this.on.onState("transcribing");
      void transcribe(audio, this.input)
        .then((text) => (text ? this.on.onText(text, true) : this.on.onError("no_speech")))
        .catch((error: Error) => this.on.onError(error.message || "provider_error"))
        .finally(() => this.on.onState("idle"));
    };
    recorder.start(1000);
    this.on.onState("recording");
  }

  private startBrowser(): void {
    const Ctor = speechRecognition();
    if (!Ctor) return this.on.onError("dictation_unavailable");
    const recognition = new Ctor();
    this.recognition = recognition;
    recognition.lang = this.input.language.startsWith("de") ? "de-DE" : "en-US";
    recognition.continuous = true;
    recognition.interimResults = true;
    let done = "";
    let heard = false;
    recognition.onresult = (event) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i]!;
        if (result.isFinal) done += result[0]!.transcript;
        else interim += result[0]!.transcript;
      }
      heard = true;
      this.on.onText((done + interim).trim(), false);
    };
    recognition.onerror = (event) => {
      if (event.error === "not-allowed" || event.error === "service-not-allowed") this.on.onError("mic_denied");
      else if (event.error !== "aborted" && event.error !== "no-speech") this.on.onError("dictation_failed");
    };
    recognition.onend = () => {
      if (!this.cancelled && heard) this.on.onText(done.trim(), true);
      this.on.onState("idle");
    };
    recognition.start();
    this.on.onState("recording");
  }

  /** Ends the recording; the text follows. */
  stop(): void {
    if (this.recorder?.state === "recording") this.recorder.stop();
    this.recognition?.stop();
  }

  /** Ends without text (e.g. leaving the project). */
  cancel(): void {
    this.cancelled = true;
    if (this.recorder?.state === "recording") this.recorder.stop();
    else this.release();
    this.recognition?.abort();
  }

  private release(): void {
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = null;
  }
}
