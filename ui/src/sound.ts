/**
 * Synthesised tactical naval audio cues using the Web Audio API.
 *
 * Zero external audio files. AudioContext is lazily initialised/resumed on the
 * first user interaction to comply cleanly with browser autoplay policies.
 */

const MUTE_STORAGE_KEY = 'battleship:muted';

let audioCtx: AudioContext | null = null;
let noiseBuffer: AudioBuffer | null = null;
let unlocked = false;

function readStoredMute(): boolean {
  try {
    return localStorage.getItem(MUTE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

let muted = readStoredMute();

export function isMuted(): boolean {
  return muted;
}

export function setMuted(next: boolean): void {
  muted = next;
  try {
    localStorage.setItem(MUTE_STORAGE_KEY, muted ? '1' : '0');
  } catch {
    /* private mode */
  }
}

export function toggleMute(): boolean {
  setMuted(!muted);
  if (!muted) {
    ensureContext();
  }
  return muted;
}

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

function ensureContext(): AudioContext | null {
  if (muted) return null;
  const Ctor = getAudioContextCtor();
  if (!Ctor) return null;

  if (!audioCtx) {
    try {
      audioCtx = new Ctor();
    } catch {
      return null;
    }
  }
  if (audioCtx.state === 'suspended') {
    void audioCtx.resume().catch(() => {
      /* autoplay blocked until next gesture */
    });
  }
  return audioCtx;
}

function getNoiseBuffer(ctx: AudioContext): AudioBuffer {
  if (noiseBuffer && noiseBuffer.sampleRate === ctx.sampleRate) {
    return noiseBuffer;
  }
  const length = Math.floor(ctx.sampleRate * 0.5);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) {
    data[i] = Math.random() * 2 - 1;
  }
  noiseBuffer = buffer;
  return buffer;
}

/**
 * Attach one-shot gesture listeners so AudioContext unlocks cleanly on the
 * player's first click, tap, or keypress.
 */
export function initSound(): void {
  if (unlocked || typeof window === 'undefined') return;
  const unlock = () => {
    unlocked = true;
    if (!muted) {
      ensureContext();
    }
    window.removeEventListener('pointerdown', unlock, true);
    window.removeEventListener('keydown', unlock, true);
  };
  window.addEventListener('pointerdown', unlock, true);
  window.addEventListener('keydown', unlock, true);
}

/**
 * Turn start: crisp sonar/radar ping (short high-frequency sine sweep with
 * gentle harmonic shimmer and smooth exponential decay).
 */
export function playTurnStart(): void {
  const ctx = ensureContext();
  if (!ctx || ctx.state !== 'running') return;
  const now = ctx.currentTime;

  const osc = ctx.createOscillator();
  const harmonic = ctx.createOscillator();
  const gain = ctx.createGain();
  const hGain = ctx.createGain();

  osc.type = 'sine';
  osc.frequency.setValueAtTime(1260, now);
  osc.frequency.exponentialRampToValueAtTime(1480, now + 0.055);
  osc.frequency.exponentialRampToValueAtTime(1320, now + 0.34);

  harmonic.type = 'sine';
  harmonic.frequency.setValueAtTime(2520, now);
  harmonic.frequency.exponentialRampToValueAtTime(2640, now + 0.18);

  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.linearRampToValueAtTime(0.11, now + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.36);

  hGain.gain.setValueAtTime(0.0001, now);
  hGain.gain.linearRampToValueAtTime(0.025, now + 0.01);
  hGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.18);

  osc.connect(gain);
  harmonic.connect(hGain);
  gain.connect(ctx.destination);
  hGain.connect(ctx.destination);

  osc.start(now);
  harmonic.start(now);
  osc.stop(now + 0.38);
  harmonic.stop(now + 0.2);
}

/**
 * Miss: soft water splash (brief band-pass filtered white noise burst).
 */
export function playMiss(): void {
  const ctx = ensureContext();
  if (!ctx || ctx.state !== 'running') return;
  const now = ctx.currentTime;

  const src = ctx.createBufferSource();
  src.buffer = getNoiseBuffer(ctx);

  const filter = ctx.createBiquadFilter();
  filter.type = 'bandpass';
  filter.Q.setValueAtTime(1.4, now);
  filter.frequency.setValueAtTime(1150, now);
  filter.frequency.exponentialRampToValueAtTime(420, now + 0.22);

  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.linearRampToValueAtTime(0.14, now + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.24);

  src.connect(filter);
  filter.connect(gain);
  gain.connect(ctx.destination);

  src.start(now);
  src.stop(now + 0.26);
}

/**
 * Hit: muffled naval explosion (low-frequency pitch drop + short low-pass
 * filtered noise rumble).
 */
export function playHit(): void {
  const ctx = ensureContext();
  if (!ctx || ctx.state !== 'running') return;
  const now = ctx.currentTime;

  // Low thump body
  const osc = ctx.createOscillator();
  const oscGain = ctx.createGain();
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(155, now);
  osc.frequency.exponentialRampToValueAtTime(42, now + 0.26);

  oscGain.gain.setValueAtTime(0.0001, now);
  oscGain.gain.linearRampToValueAtTime(0.24, now + 0.012);
  oscGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.3);

  osc.connect(oscGain);
  oscGain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + 0.32);

  // Filtered rumble burst
  const src = ctx.createBufferSource();
  src.buffer = getNoiseBuffer(ctx);

  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.setValueAtTime(520, now);
  lp.frequency.exponentialRampToValueAtTime(140, now + 0.26);

  const nGain = ctx.createGain();
  nGain.gain.setValueAtTime(0.0001, now);
  nGain.gain.linearRampToValueAtTime(0.16, now + 0.015);
  nGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);

  src.connect(lp);
  lp.connect(nGain);
  nGain.connect(ctx.destination);

  src.start(now);
  src.stop(now + 0.3);
}

/**
 * Ship sunk: short tactical klaxon / two-tone alarm pulse.
 */
export function playSunk(): void {
  const ctx = ensureContext();
  if (!ctx || ctx.state !== 'running') return;
  const now = ctx.currentTime;

  const pulses: Array<{ start: number; dur: number; f0: number; f1: number }> = [
    { start: 0, dur: 0.14, f0: 520, f1: 440 },
    { start: 0.18, dur: 0.22, f0: 440, f1: 350 },
  ];

  for (const p of pulses) {
    const t0 = now + p.start;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(p.f0, t0);
    osc.frequency.linearRampToValueAtTime(p.f1, t0 + p.dur);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(1350, t0);

    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.linearRampToValueAtTime(0.11, t0 + 0.015);
    gain.gain.setValueAtTime(0.1, t0 + p.dur - 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + p.dur);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);

    osc.start(t0);
    osc.stop(t0 + p.dur + 0.02);
  }
}
