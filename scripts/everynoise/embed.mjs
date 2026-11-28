// Étape 2 : empreintes (embeddings Discogs-EffNet) des extraits du catalogue.
//
// Pour chaque extrait de data/everynoise/catalog.jsonl (une seule fois par URL, même s'il est
// dans plusieurs genres) : téléchargement du MP3 (30 s), décodage, mono, 16 kHz, découpe en
// fenêtres de ~2 s traitées comme dans l'appli (worker.js : normalisation du niveau, mel, modèle),
// puis moyenne des 1280 valeurs « embeddings ». L'audio n'est jamais écrit sur le disque.
//
// Écrit data/everynoise/embeddings.jsonl : { url, n, q, scale } (même format int8 base64 que
// les corrections : valeur = octet signé × scale ; n = nombre de fenêtres moyennées).
// Les échecs (extrait retiré, 404…) vont dans failed.jsonl et ne sont pas retentés.
//
//   node scripts/everynoise/embed.mjs [--per-genre 10] [--max 1000] [--shard 0/4]
// --per-genre : seulement les N premiers extraits de chaque genre (les suivants pourront être ajoutés plus tard).
// --shard i/n : ne traite que la part i des n parts ; lancer n processus (un par cœur) va n fois plus vite.
// --genres fichier.json : seulement ces genres (liste de noms, ou objet dont les clés sont les noms).
import { readFile, appendFile } from 'fs/promises';
import { join } from 'path';
import * as ort from 'onnxruntime-web';
import { MPEGDecoder } from 'mpg123-decoder';
import { melFrame, SR, FRAME, HOP, BANDS } from '../../public/mel.js';
import { Resampler } from '../../public/resampler.js';
import { arg, DATA, ROOT, fetchRetry } from './common.mjs';

ort.env.wasm.numThreads = 1;
const CONCURRENCY = Number(arg('concurrency', 4));
const MAX = Number(arg('max', Infinity));
const PER_GENRE = Number(arg('per-genre', Infinity));
const [SHARD, SHARDS] = arg('shard', '0/1').split('/').map(Number);
const shardOf = (url) => { let h = 0; for (const c of url) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % SHARDS; };
const PATCH = 128;
const WINDOW = HOP * (PATCH - 1) + FRAME;
// Mêmes réglages que public/worker.js
const SILENCE_RMS = 0.003;
const TARGET_RMS = 0.12;
const MAX_GAIN = 40;

const readJsonl = async (file) => {
  try {
    return (await readFile(file, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
};

/** Même encodage que encodeEmbedding (public/feedback.js), côté Node. */
function encode(vec) {
  let max = 0;
  for (const v of vec) max = Math.max(max, Math.abs(v));
  const scale = max / 127 || 1;
  const bytes = Int8Array.from(vec, (v) => Math.round(v / scale));
  return { q: Buffer.from(bytes.buffer).toString('base64'), scale };
}

/** MP3 → audio mono 16 kHz. */
async function decodeMp3(buf) {
  const decoder = new MPEGDecoder();
  await decoder.ready;
  try {
    const { channelData, samplesDecoded, sampleRate } = decoder.decode(new Uint8Array(buf));
    if (!samplesDecoded) throw new Error('MP3 illisible');
    const mono = new Float32Array(samplesDecoded);
    for (const ch of channelData) for (let i = 0; i < samplesDecoded; i++) mono[i] += ch[i] / channelData.length;
    return new Resampler(sampleRate, SR).process(mono);
  } finally {
    decoder.free();
  }
}

/** Fenêtres de ~2 s sans recouvrement → spectrogrammes mel [n, 128, 96] (silences ignorés). */
export function patches(x) {
  const mels = [];
  for (let s = 0; s + WINDOW <= x.length; s += WINDOW) {
    const w = x.slice(s, s + WINDOW);
    let sum = 0;
    for (let i = 0; i < WINDOW; i++) sum += w[i] * w[i];
    const rms = Math.sqrt(sum / WINDOW);
    if (rms < SILENCE_RMS) continue;
    const gain = Math.min(MAX_GAIN, TARGET_RMS / rms);
    for (let i = 0; i < WINDOW; i++) w[i] *= gain;
    const mel = new Float32Array(PATCH * BANDS);
    for (let f = 0; f < PATCH; f++) mel.set(melFrame(w.subarray(f * HOP, f * HOP + FRAME)), f * BANDS);
    mels.push(mel);
  }
  return mels;
}

async function main() {
  let catalog = await readJsonl(join(DATA, 'catalog.jsonl'));
  if (arg('genres')) {
    const only = JSON.parse(await readFile(arg('genres'), 'utf8'));
    const names = new Set(Array.isArray(only) ? only : Object.keys(only));
    catalog = catalog.filter((g) => names.has(g.genre));
  }
  if (!catalog.length) throw new Error('Catalogue vide : lancez d\'abord node scripts/everynoise/fetch.mjs');
  const outFile = join(DATA, 'embeddings.jsonl');
  const failFile = join(DATA, 'failed.jsonl');
  const skip = new Set([...(await readJsonl(outFile)), ...(await readJsonl(failFile))].map((r) => r.url));
  const urls = [...new Set(catalog.flatMap((g) => g.samples.slice(0, PER_GENRE).map((s) => s.url)))]
    .filter((u) => !skip.has(u) && shardOf(u) === SHARD).slice(0, MAX);
  console.log(`${urls.length} extraits à traiter (${skip.size} déjà faits ou en échec)`);
  if (!urls.length) return;

  const modelPath = join(ROOT, 'public', 'models', 'discogs-effnet-bsdynamic-1.onnx');
  const session = await ort.InferenceSession.create(await readFile(modelPath).catch(() => {
    throw new Error('Modèle absent : lancez d\'abord npm run setup');
  }));
  if (!session.outputNames.includes('embeddings')) throw new Error(`Sortie « embeddings » absente (${session.outputNames})`);

  // Téléchargement et décodage en parallèle, inférence une à une (un seul thread WASM).
  let next = 0, done = 0, failed = 0;
  const t0 = Date.now();
  let queue = Promise.resolve();
  async function work() {
    while (next < urls.length) {
      const url = urls[next++];
      try {
        const mels = patches(await decodeMp3(await fetchRetry(url)));
        if (!mels.length) throw new Error('extrait silencieux ou trop court');
        const result = queue.then(async () => {
          const input = new Float32Array(mels.length * PATCH * BANDS);
          mels.forEach((m, i) => input.set(m, i * PATCH * BANDS));
          const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [mels.length, PATCH, BANDS]) });
          const e = out.embeddings.data, dim = e.length / mels.length;
          const mean = new Float32Array(dim);
          for (let i = 0; i < e.length; i++) mean[i % dim] += e[i] / mels.length;
          return mean;
        });
        queue = result.catch(() => {});
        const mean = await result;
        await appendFile(outFile, JSON.stringify({ url, n: mels.length, ...encode(mean) }) + '\n');
        done++;
      } catch (err) {
        failed++;
        await appendFile(failFile, JSON.stringify({ url, error: String(err.message || err) }) + '\n');
      }
      const k = done + failed;
      if (k % 25 === 0 || k === urls.length) {
        const rate = k / ((Date.now() - t0) / 1000);
        console.log(`${k}/${urls.length} (${failed} échecs) · ${rate.toFixed(1)}/s · reste ~${Math.round((urls.length - k) / rate / 60)} min`);
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, work));
  console.log(`OK : ${done} empreintes, ${failed} échecs. Étape suivante : python scripts/everynoise/train.py`);
}

await main();
