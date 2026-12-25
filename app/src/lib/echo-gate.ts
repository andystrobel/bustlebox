// Echo gate for voice calls (docs/voice.md, "Echo gate").
// The browser's echo cancellation does not catch all of the voice's own audio on every device
// (seen on Macs with built-in speakers). What slips through reaches the provider as "the user
// speaking": the voice stops mid-sentence and later answers its own words. While the voice is
// audible, the gate passes microphone audio only when it is clearly louder than the expected
// echo; otherwise it sends silence. The expected echo is the playback level times the coupling
// between speaker and microphone, learned during the call.

/** How much louder than the expected echo the microphone must be to count as the user. */
const MARGIN = 2.5;
/** Consecutive loud chunks (~40 ms each) before the user counts as talking over the voice. */
const LOUD_CHUNKS = 3;
/** Chunks kept back while closed, sent first when the gate opens (the start of the words). */
const HOLD_CHUNKS = 6;
/** Playback level below which the voice counts as silent. */
const QUIET = 0.002;
/** Coupling before anything is learned: echo as loud as the playback (no cancellation). */
const START_COUPLING = 1;
/** Per chunk, how fast the playback reference decays (covers speaker latency and room tail). */
const REF_DECAY = 0.7;
/** Lowest coupling: some echo is always expected, so a short lapse of cancellation stays out. */
const MIN_COUPLING = 0.05;

export class EchoGate {
  private coupling = START_COUPLING;
  private ref = 0;
  private loud = 0;
  private open = false;
  private held: Int16Array[] = [];

  /**
   * One microphone chunk plus the current playback level (RMS, 0..1). Returns the chunks to
   * send: the chunk itself, silence in its place, or held chunks followed by it.
   */
  push(chunk: Int16Array, playbackLevel: number): Int16Array[] {
    this.ref = Math.max(playbackLevel, this.ref * REF_DECAY);
    if (this.ref < QUIET) {
      this.reset();
      return [chunk];
    }
    if (this.open) return [chunk];
    const mic = rms(chunk);
    const expected = this.coupling * this.ref;
    if (mic > expected * MARGIN) {
      this.loud++;
      if (this.loud >= LOUD_CHUNKS) {
        // The user talks over the voice: let everything through until the voice is quiet.
        this.open = true;
        const out = [...this.held, chunk];
        this.held = [];
        return out;
      }
    } else {
      this.loud = 0;
      // Learn the coupling from what is (most likely) only echo; down fast, up slowly.
      const seen = mic / this.ref;
      const next = seen < this.coupling ? this.coupling * 0.8 + seen * 0.2 : this.coupling * 0.95 + seen * 0.05;
      this.coupling = Math.max(MIN_COUPLING, Math.min(START_COUPLING, next));
    }
    this.held.push(chunk);
    if (this.held.length > HOLD_CHUNKS) this.held.shift();
    return [new Int16Array(chunk.length)];
  }

  private reset() {
    this.loud = 0;
    this.open = false;
    this.held = [];
  }
}

export function rms(chunk: Int16Array): number {
  if (chunk.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < chunk.length; i++) {
    const v = chunk[i]! / 0x8000;
    sum += v * v;
  }
  return Math.sqrt(sum / chunk.length);
}
