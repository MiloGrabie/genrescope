// Compare le modèle d'origine et le modèle fusionné (merge.py) sur un fichier WAV PCM 16 bits mono.
//   node scripts/everynoise/compare.mjs morceau.wav
import * as ort from 'onnxruntime-web';
import { readFile } from 'fs/promises';
import { melFrame, FRAME, HOP, BANDS } from '../../public/mel.js';
import { Resampler } from '../../public/resampler.js';
ort.env.wasm.numThreads = 1;
const R = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const labels = JSON.parse(await readFile(R + 'public/models/labels.json'));
const wav = await readFile(process.argv[2]);
const sr = wav.readUInt32LE(24), pcm = new Int16Array(wav.buffer, wav.byteOffset + 44, (wav.length - 44) >> 1);
const x = new Resampler(sr, 16000).process(Float32Array.from(pcm, (v) => v / 32768));
const W = HOP * 127 + FRAME, mels = [];
for (let s = 0; s + W <= x.length; s += W) {
  const w = x.slice(s, s + W); let e = 0; for (const v of w) e += v * v;
  const g = Math.min(40, 0.12 / Math.sqrt(e / W)); for (let i = 0; i < W; i++) w[i] *= g;
  const m = new Float32Array(128 * BANDS);
  for (let f = 0; f < 128; f++) m.set(melFrame(w.subarray(f * HOP, f * HOP + FRAME)), f * BANDS);
  mels.push(m);
}
const input = new Float32Array(mels.length * 128 * BANDS); mels.forEach((m, i) => input.set(m, i * 128 * BANDS));
for (const f of ['public/models/discogs-effnet-bsdynamic-1.onnx', 'data/everynoise/merged/discogs-effnet-everynoise.onnx']) {
  const s = await ort.InferenceSession.create(await readFile(R + f));
  const out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', input, [mels.length, 128, BANDS]) });
  const a = out.activations.data, mean = new Float32Array(400);
  for (let i = 0; i < a.length; i++) mean[i % 400] += a[i] / mels.length;
  console.log(f.split('/').pop(), 'emb[0..2]', [...out.embeddings.data.slice(0, 3)].map((v) => v.toFixed(4)).join(' '));
  console.log('  ', [...mean].map((v, i) => [v, i]).sort((p, q) => q[0] - p[0]).slice(0, 5).map(([v, i]) => `${labels[i].style} ${(v * 100).toFixed(0)} %`).join(' · '));
}
