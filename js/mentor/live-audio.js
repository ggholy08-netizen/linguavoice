// Audio for the live mentor.
// MicStream: microphone → 16 kHz, 16-bit mono PCM in 100 ms chunks (what Gemini Live expects).
// PcmPlayer: the mentor's 24 kHz, 16-bit PCM chunks → gapless playback, can be cut off at once (barge-in).
import { AppError } from "../utils.js";

const AC = () => window.AudioContext || window.webkitAudioContext;
const OUT_RATE = 16000;
const CHUNK = 1600; // samples = 100 ms at 16 kHz

// Runs in the audio thread: averages input samples into 16 kHz bins (a simple low-pass + resample),
// converts to Int16 and posts 100 ms chunks plus a level value.
const WORKLET = `
class LvMentorCapture extends AudioWorkletProcessor {
  constructor() { super(); this.ratio = sampleRate / ${OUT_RATE}; this.acc = 0; this.cnt = 0; this.pos = 0;
    this.out = new Int16Array(${CHUNK}); this.n = 0; this.sq = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      const v = ch[i]; this.acc += v; this.cnt++; this.sq += v * v; this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        const s = Math.max(-1, Math.min(1, this.acc / this.cnt));
        this.out[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
        this.acc = 0; this.cnt = 0;
        if (this.n === ${CHUNK}) {
          const level = Math.sqrt(this.sq / (${CHUNK} * this.ratio));
          this.port.postMessage({ pcm: this.out.buffer, level }, [this.out.buffer]);
          this.out = new Int16Array(${CHUNK}); this.n = 0; this.sq = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor("lv-mentor-capture", LvMentorCapture);`;

export class MicStream {
  constructor({ onChunk, onLevel }) { this.onChunk = onChunk; this.onLevel = onLevel; this.muted = false; this.ctx = null; }

  async start() {
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
    } catch (e) {
      const n = e && e.name;
      if (n === "NotAllowedError" || n === "SecurityError") throw new AppError("mic_denied");
      if (n === "NotFoundError" || n === "OverconstrainedError") throw new AppError("mic_notfound");
      if (n === "NotReadableError" || n === "AbortError") throw new AppError("mic_busy");
      throw new AppError("mic_failed");
    }
    this.stream = stream;
    const ctx = this.ctx = new (AC())({ latencyHint: "interactive" });
    if (ctx.state !== "running") { try { await ctx.resume(); } catch { /* */ } }
    this.src = ctx.createMediaStreamSource(stream);
    this.sink = ctx.createGain(); this.sink.gain.value = 0; this.sink.connect(ctx.destination);
    const deliver = (pcm, level) => {
      if (this.stopped) return;
      this.onLevel && this.onLevel(Math.min(1, level / 0.08));
      if (!this.muted) this.onChunk(pcm);
    };
    if (ctx.audioWorklet && window.AudioWorkletNode) {
      try {
        const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
        await ctx.audioWorklet.addModule(url);
        URL.revokeObjectURL(url);
        this.node = new AudioWorkletNode(ctx, "lv-mentor-capture");
        this.node.port.onmessage = e => deliver(e.data.pcm, e.data.level);
      } catch { this.node = null; }
    }
    if (!this.node) { // old browsers: the same resampling on the main thread
      const ratio = ctx.sampleRate / OUT_RATE;
      let acc = 0, cnt = 0, pos = 0, out = new Int16Array(CHUNK), n = 0, sq = 0;
      this.node = ctx.createScriptProcessor(2048, 1, 1);
      this.node.onaudioprocess = ev => {
        const ch = ev.inputBuffer.getChannelData(0);
        for (let i = 0; i < ch.length; i++) {
          const v = ch[i]; acc += v; cnt++; sq += v * v; pos += 1;
          if (pos >= ratio) {
            pos -= ratio; const s = Math.max(-1, Math.min(1, acc / cnt));
            out[n++] = s < 0 ? s * 0x8000 : s * 0x7fff; acc = 0; cnt = 0;
            if (n === CHUNK) { deliver(out.buffer, Math.sqrt(sq / (CHUNK * ratio))); out = new Int16Array(CHUNK); n = 0; sq = 0; }
          }
        }
      };
    }
    this.src.connect(this.node); this.node.connect(this.sink);
    if (this.stopped) this.stop();
  }

  setMuted(m) { this.muted = !!m; }

  stop() {
    this.stopped = true;
    try { if (this.node) { if (this.node.port) this.node.port.onmessage = null; else this.node.onaudioprocess = null; this.node.disconnect(); } } catch { /* */ }
    try { this.src && this.src.disconnect(); } catch { /* */ }
    try { this.stream && this.stream.getTracks().forEach(t => t.stop()); } catch { /* */ }
    try { this.ctx && this.ctx.close(); } catch { /* */ }
    this.node = this.src = this.stream = this.ctx = null;
  }
}

export class PcmPlayer {
  constructor({ onSpeaking } = {}) { this.onSpeaking = onSpeaking; this.sources = new Set(); this.next = 0; this.speaking = false; }

  /** Call inside a tap/click: iPhone only starts audio that was unlocked by a user gesture. */
  unlock() {
    if (!this.ctx) {
      this.ctx = new (AC())({ latencyHint: "interactive" });
      this.gain = this.ctx.createGain();
      this.analyser = this.ctx.createAnalyser(); this.analyser.fftSize = 512;
      this.gain.connect(this.analyser); this.analyser.connect(this.ctx.destination);
      this.buf = new Float32Array(this.analyser.fftSize);
    }
    if (this.ctx.state !== "running") this.ctx.resume().catch(() => {});
    // a tiny silent buffer finishes the unlock on iOS
    const b = this.ctx.createBuffer(1, 1, 22050), s = this.ctx.createBufferSource(); s.buffer = b; s.connect(this.ctx.destination); s.start(0);
  }

  /** Queue one chunk of 24 kHz 16-bit PCM (ArrayBuffer). */
  push(ab) {
    if (!this.ctx || !ab || ab.byteLength < 2) return;
    const pcm = new Int16Array(ab, 0, ab.byteLength >> 1);
    const f = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) f[i] = pcm[i] / 0x8000;
    const buf = this.ctx.createBuffer(1, f.length, 24000);
    buf.copyToChannel ? buf.copyToChannel(f, 0) : buf.getChannelData(0).set(f);
    const src = this.ctx.createBufferSource();
    src.buffer = buf; src.connect(this.gain);
    const t = Math.max(this.ctx.currentTime + 0.04, this.next);
    src.start(t);
    this.next = t + buf.duration;
    this.sources.add(src);
    src.onended = () => { this.sources.delete(src); if (!this.sources.size) this.setSpeaking(false); };
    this.setSpeaking(true);
  }

  /** Stop everything at once (the learner interrupted, or skip). */
  flush() {
    this.sources.forEach(s => { try { s.onended = null; s.stop(); } catch { /* */ } });
    this.sources.clear(); this.next = 0; this.setSpeaking(false);
  }

  setSpeaking(on) { if (on !== this.speaking) { this.speaking = on; this.onSpeaking && this.onSpeaking(on); } }

  level() {
    if (!this.analyser || !this.speaking) return 0;
    this.analyser.getFloatTimeDomainData(this.buf);
    let s = 0; for (let i = 0; i < this.buf.length; i++) s += this.buf[i] * this.buf[i];
    return Math.min(1, Math.sqrt(s / this.buf.length) / 0.15);
  }

  close() { this.flush(); try { this.ctx && this.ctx.close(); } catch { /* */ } this.ctx = null; }
}
