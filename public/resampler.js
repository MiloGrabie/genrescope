// --- Rééchantillonneur sinc fenêtré (streaming) ---------------------------
export class Resampler {
  constructor(inRate, outRate) {
    this.ratio = inRate / outRate;
    this.passthrough = inRate === outRate;
    this.half = 16;
    this.fc = Math.min(1, 1 / this.ratio) * 0.95;
    this.buf = new Float32Array(0);
    this.pos = this.half; // position fractionnaire dans buf
  }
  kernel(x) {
    if (Math.abs(x) >= this.half) return 0;
    const w = 0.42 + 0.5 * Math.cos((Math.PI * x) / this.half) + 0.08 * Math.cos((2 * Math.PI * x) / this.half);
    const a = Math.PI * this.fc * x;
    return this.fc * w * (x === 0 ? 1 : Math.sin(a) / a);
  }
  process(chunk) {
    if (this.passthrough) return chunk;
    const merged = new Float32Array(this.buf.length + chunk.length);
    merged.set(this.buf);
    merged.set(chunk, this.buf.length);
    const out = [];
    while (this.pos + this.half < merged.length) {
      const c = Math.floor(this.pos), frac = this.pos - c;
      let s = 0;
      for (let k = -this.half + 1; k <= this.half; k++) s += merged[c + k] * this.kernel(k - frac);
      out.push(s);
      this.pos += this.ratio;
    }
    const keep = Math.floor(this.pos) - this.half;
    this.buf = merged.slice(keep);
    this.pos -= keep;
    return Float32Array.from(out);
  }
}
