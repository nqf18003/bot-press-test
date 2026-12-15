'use strict';
// 呼び出し音の聞き分け（段階 2）。
// switchbot-voice/ の audio.py・chime_setup.py（ChimeDetector）と同じ計算を JavaScript に移したもの。
// 値も switchbot-voice/chime.json と同じ（2026-12-14 に玄関チャイムを録って測った値）。

const CH_RATE = 16000;   // 1 秒あたりのサンプル数
const CH_FRAME = 2048;   // 1 回に調べる長さ（約 0.13 秒）
const CH_HOP = 512;      // ずらす量（約 0.03 秒ごとに調べる）
const CH_FMIN = 300, CH_FMAX = 4000;  // 探す高さの範囲（Hz）

const CHIME_DEFAULT = {
  tones: [587.7, 740.0, 879.9],   // この順に鳴る（レ・ファ#・ラ）
  tol: 4.0,                        // 高さのずれの許し幅（Hz）
  min_sec: 0.25,                   // 1 音がこれだけ続いたら「鳴った」
  last_sec: 0.5,                   // 最後の音はこれだけ続くこと
  gaps: [[0.21, 0.85], [0.19, 0.79]],  // 音と音の鳴り始めの間（秒）の範囲
  threshold: 20.0,                 // とがり具合（周りの何倍か）の基準
};
const CHIME_COOLDOWN_SEC = 20;     // 一度聞き取ったら、この秒数は反応しない（switchbot-voice の cooldown_sec）

// ---- 高さを調べる部品（audio.py と同じ） ----
const ChSpec = (() => {
  const N = CH_FRAME;
  const binHz = CH_RATE / N;
  const nb = N / 2 + 1;
  const freqs = new Float64Array(nb);
  for (let k = 0; k < nb; k++) freqs[k] = k * binHz;
  const window = new Float64Array(N);   // numpy.hanning と同じ
  for (let i = 0; i < N; i++) window[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
  let bandLo = -1, bandHi = -1;
  for (let k = 0; k < nb; k++) {
    if (freqs[k] >= CH_FMIN && freqs[k] <= CH_FMAX) { if (bandLo < 0) bandLo = k; bandHi = k; }
  }
  const bandBuf = new Float64Array(bandHi - bandLo + 1);

  // FFT（2 のべき乗の長さ）
  const bits = Math.log2(N);
  const rev = new Uint32Array(N);
  for (let i = 0; i < N; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r = (r << 1) | ((i >> b) & 1);
    rev[i] = r;
  }
  const cosT = new Float64Array(N / 2), sinT = new Float64Array(N / 2);
  for (let i = 0; i < N / 2; i++) { cosT[i] = Math.cos(2 * Math.PI * i / N); sinT[i] = -Math.sin(2 * Math.PI * i / N); }
  const re = new Float64Array(N), im = new Float64Array(N);

  // 1 フレームの強さ（周波数ごと）。返す配列には .med（範囲内の強さの真ん中の値）も付ける
  function spectrum(frame) {
    for (let i = 0; i < N; i++) { re[rev[i]] = frame[i] * window[i]; im[rev[i]] = 0; }
    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1, step = N / size;
      for (let s = 0; s < N; s += size) {
        for (let j = 0; j < half; j++) {
          const c = cosT[j * step], d = sinT[j * step];
          const a = s + j, b = a + half;
          const tr = re[b] * c - im[b] * d, ti = re[b] * d + im[b] * c;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
    const spec = new Float64Array(nb);
    for (let k = 0; k < nb; k++) spec[k] = Math.hypot(re[k], im[k]);
    for (let k = bandLo; k <= bandHi; k++) bandBuf[k - bandLo] = spec[k];
    bandBuf.sort();
    const n = bandBuf.length;
    spec.med = (n % 2 ? bandBuf[(n - 1) / 2] : (bandBuf[n / 2 - 1] + bandBuf[n / 2]) / 2) + 1e-9;
    return spec;
  }

  // k 番目の山の頂上を、両どなりとの比べ方から 1Hz 以下まで細かく求める
  function fine(spec, k) {
    if (k <= 0 || k >= spec.length - 1) return freqs[k];
    const a = Math.log(spec[k - 1] + 1e-12), b = Math.log(spec[k] + 1e-12), c = Math.log(spec[k + 1] + 1e-12);
    const d = a - 2 * b + c;
    return freqs[k] + (d < 0 ? 0.5 * (a - c) / d : 0) * binHz;
  }

  // 範囲内でいちばん強い高さと、そのとがり具合（周りの何倍か）と強さ
  function peak(spec) {
    let k = bandLo;
    for (let j = bandLo + 1; j <= bandHi; j++) if (spec[j] > spec[k]) k = j;
    return [fine(spec, k), spec[k] / spec.med, spec[k]];
  }

  // freq の近く（±search Hz）でいちばん強い山の、とがり具合と細かい高さ
  function tonePeak(spec, freq, search = 20.0) {
    let k = -1;
    for (let j = 0; j < nb; j++) {
      if (freqs[j] >= freq - search && freqs[j] <= freq + search && (k < 0 || spec[j] > spec[k])) k = j;
    }
    if (k < 0) return [0, 0];
    return [spec[k] / spec.med, fine(spec, k)];
  }

  return { spectrum, peak, tonePeak };
})();

// ---- 聞き分け（chime_setup.py の ChimeDetector と同じ） ----
// tones の高さの音が、この順番で、決まった間で鳴ったら true を返す。
// それぞれの音について、基準より強い・高さが ±tol 以内・その瞬間いちばん目立つ音の半分以上の強さ・
// min_sec 秒以上続いた（最後の音は last_sec 秒以上）をすべて満たしたときだけ「鳴った」と数える。
class ChimeDetector {
  constructor(cfg) {
    this.c = cfg;
    this.tol = cfg.tol ?? 4.0;
    const n = cfg.tones.length;
    // Python の round は偶数への丸めだが、ここで出てくる値（7.8・15.6）では同じ結果になる
    this.need = new Array(n).fill(Math.max(1, Math.round((cfg.min_sec ?? 0.25) * CH_RATE / CH_HOP)));
    this.need[n - 1] = Math.max(this.need[n - 1], Math.round((cfg.last_sec ?? 0.5) * CH_RATE / CH_HOP));
    this.slack = this.need[n - 1] * CH_HOP / CH_RATE;
    this.run = new Array(n).fill(0);  // 何フレーム続けて鳴っているか
    this.step = 0;                    // いくつ目の音まで来たか
    this.tLast = 0;                   // 前の音の鳴り始め
    this.lit = new Array(n).fill(false);  // 画面用：この瞬間、条件を満たしている音
  }

  feed(spec, t) {
    const c = this.c;
    const top = ChSpec.peak(spec)[1];
    const confirmed = [];
    c.tones.forEach((f, i) => {
      const [r, fe] = ChSpec.tonePeak(spec, f);
      const on = r > c.threshold && r >= 0.5 * top && Math.abs(fe - f) <= this.tol;
      this.lit[i] = on;
      if (on) {
        this.run[i] += 1;
        if (this.run[i] === this.need[i]) confirmed.push([i, t - (this.need[i] - 1) * CH_HOP / CH_RATE]);
      } else {
        this.run[i] = 0;
      }
    });
    if (this.step > 0 && t - this.tLast > c.gaps[this.step - 1][1] + this.slack) this.step = 0;
    for (const [i, onset] of confirmed) {
      if (this.step > 0 && i === this.step) {
        const [lo, hi] = c.gaps[this.step - 1];
        const g = onset - this.tLast;
        if (lo <= g && g <= hi) {
          this.step += 1;
          this.tLast = onset;
          if (this.step === c.tones.length) { this.step = 0; return true; }
          continue;
        }
      }
      if (i === 0) { this.step = 1; this.tLast = onset; }
    }
    return false;
  }
}

// ---- マイクを聞き続ける ----
// getUserMedia の音を 16000 Hz にそろえ、0.03 秒ごとに ChimeDetector に渡す。
const CH_WORKLET = `
class ChBlock extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(${CH_HOP}); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i];
      if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice()); this.n = 0; }
    }
    return true;
  }
}
registerProcessor('ch-block', ChBlock);`;

class ChimeListener {
  constructor(cfg, onHit, onFrame) {
    this.cfg = cfg;
    this.onHit = onHit;      // 聞き取ったとき
    this.onFrame = onFrame;  // 画面の表示用（間引いて呼ぶ）
    this.running = false;
  }

  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    // できれば 16000 Hz で動かす（Chrome がマイクの音をそろえてくれる）。だめならふつうの速さで動かして自分でそろえる
    try {
      this.ctx = new AudioContext({ sampleRate: CH_RATE });
      this.src = this.ctx.createMediaStreamSource(this.stream);
    } catch (e) {
      if (this.ctx) this.ctx.close();
      this.ctx = new AudioContext();
      this.src = this.ctx.createMediaStreamSource(this.stream);
    }
    this.inRate = this.ctx.sampleRate;
    const url = URL.createObjectURL(new Blob([CH_WORKLET], { type: 'text/javascript' }));
    await this.ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    this.node = new AudioWorkletNode(this.ctx, 'ch-block');
    this.mute = this.ctx.createGain();
    this.mute.gain.value = 0;  // スピーカーには出さない
    this.src.connect(this.node).connect(this.mute).connect(this.ctx.destination);

    this.det = new ChimeDetector(this.cfg);
    this.buf = new Float32Array(CH_FRAME);
    this.pending = [];   // 16000 Hz にそろえたあと、まだ使っていない音
    this.pos = 0;        // そろえるときの読み位置
    this.prev = 0;
    this.t = 0;
    this.n = 0;
    this.lastHit = -1e9;
    this.node.port.onmessage = (e) => this._input(e.data);
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    this.running = true;
  }

  stop() {
    this.running = false;
    if (this.node) this.node.port.onmessage = null;
    if (this.ctx) this.ctx.close();
    if (this.stream) this.stream.getTracks().forEach((tr) => tr.stop());
    this.ctx = this.stream = this.node = null;
  }

  _input(block) {
    if (this.inRate === CH_RATE) { this._hop(block); return; }
    // ふつうの速さ（48000 Hz など）から 16000 Hz へ。間をとって読む
    const r = this.inRate / CH_RATE;
    let p = this.pos;
    while (p < block.length) {
      const i = Math.floor(p), f = p - i;
      const a = i === 0 ? this.prev : block[i - 1];
      const b = block[i];
      this.pending.push(a + (b - a) * f);
      p += r;
    }
    this.pos = p - block.length;
    this.prev = block[block.length - 1];
    while (this.pending.length >= CH_HOP) this._hop(this.pending.splice(0, CH_HOP));
  }

  _hop(block) {
    this.buf.copyWithin(0, CH_HOP);
    this.buf.set(block, CH_FRAME - CH_HOP);
    this.t += CH_HOP / CH_RATE;
    const spec = ChSpec.spectrum(this.buf);
    if (this.det.feed(spec, this.t)) {
      if (this.t - this.lastHit >= CHIME_COOLDOWN_SEC) {
        this.lastHit = this.t;
        this.onHit(false);
      } else {
        this.onHit(true);  // 続けて鳴った（反応しない間）
      }
    }
    if (this.onFrame && ++this.n % 3 === 0) {
      const [f, ratio] = ChSpec.peak(spec);
      this.onFrame({ f, ratio, lit: this.det.lit.slice(), step: this.det.step });
    }
  }
}

// ---- 試しの音（チャイムに似せた音をスピーカーから出す） ----
// 間は chime.json の gaps から逆算した本物の間（約 0.42 秒・0.38 秒）。最後の音は長く響かせる。
function playTestChime(cfg, shift = 1) {
  const ctx = new AudioContext();
  const starts = [0];
  cfg.gaps.forEach(([lo, hi]) => starts.push(starts[starts.length - 1] + (lo / 0.5 + (hi - 0.1) / 1.8) / 2));
  const t0 = ctx.currentTime + 0.1;
  cfg.tones.forEach((f, i) => {
    const last = i === cfg.tones.length - 1;
    const end = last ? starts[i] + 1.2 : starts[i + 1];
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.frequency.value = f * shift;
    g.gain.setValueAtTime(0, t0 + starts[i]);
    g.gain.linearRampToValueAtTime(0.3, t0 + starts[i] + 0.01);
    g.gain.exponentialRampToValueAtTime(last ? 0.02 : 0.1, t0 + end);
    g.gain.linearRampToValueAtTime(0, t0 + end + 0.02);
    osc.connect(g).connect(ctx.destination);
    osc.start(t0 + starts[i]);
    osc.stop(t0 + end + 0.05);
  });
  setTimeout(() => ctx.close(), (starts[starts.length - 1] + 2) * 1000);
}

if (typeof module !== 'undefined') module.exports = { CH_RATE, CH_HOP, CH_FRAME, CHIME_DEFAULT, ChSpec, ChimeDetector };
