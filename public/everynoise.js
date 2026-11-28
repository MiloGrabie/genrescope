// Genres Every Noise at Once : tête linéaire entraînée sur les empreintes Discogs-EffNet
// (scripts/everynoise/train.py). Appliquée à l'empreinte moyenne d'une écoute ; comme elle est
// linéaire, c'est la même chose que moyenner ses résultats sur chaque analyse.
// Chargée seulement quand l'utilisateur choisit « Every Noise » (~8 Mo).

const VERSION = 1; // à changer quand la tête est réentraînée (le service worker la garde en cache)
export const HEAD_URLS = [`./models/everynoise-head.json?v=${VERSION}`, `./models/everynoise-head.bin?v=${VERSION}`];

let head = null;      // { labels, dim, scales, bias, weights: Int8Array }
let loading = null;

/** Charge la tête (une seule fois). */
export function loadHead() {
  if (head) return Promise.resolve(head);
  loading ??= Promise.all(HEAD_URLS.map((u) => fetch(u).then((r) => {
    if (!r.ok) throw new Error(`genres Every Noise introuvables (${r.status})`);
    return u.includes('.json') ? r.json() : r.arrayBuffer();
  }))).then(([meta, bin]) => {
    head = { ...meta, weights: new Int8Array(bin) };
    if (head.weights.length !== head.labels.length * head.dim) throw new Error('genres Every Noise : fichier incomplet');
    return head;
  }).catch((err) => { loading = null; throw err; });
  return loading;
}

export const headReady = () => !!head;

/** Empreinte enregistrée ({ q, scale } en int8 base64, voir feedback.js) → Float32Array. */
export function decodeEmbedding(e) {
  if (!e?.q) return null;
  const bin = atob(e.q);
  const v = new Float32Array(bin.length);
  for (let i = 0; i < bin.length; i++) v[i] = ((bin.charCodeAt(i) << 24) >> 24) * e.scale;
  return v;
}

/** n meilleurs genres pour une empreinte : [{ style, genre: '', score }] (score = probabilité). */
export function rankGenres(vec, n = 5) {
  if (!head || !vec || vec.length !== head.dim) return [];
  const { labels, dim, scales, bias, weights } = head;
  const logits = new Float32Array(labels.length);
  let max = -Infinity;
  for (let c = 0, o = 0; c < labels.length; c++, o += dim) {
    let s = 0;
    for (let i = 0; i < dim; i++) s += weights[o + i] * vec[i];
    logits[c] = s * scales[c] + bias[c];
    if (logits[c] > max) max = logits[c];
  }
  let sum = 0;
  for (let c = 0; c < logits.length; c++) sum += (logits[c] = Math.exp(logits[c] - max));
  const best = [];
  for (let c = 0; c < logits.length; c++) {
    if (best.length < n || logits[c] > best[best.length - 1][0]) {
      best.push([logits[c], c]);
      best.sort((a, b) => b[0] - a[0]);
      if (best.length > n) best.pop();
    }
  }
  return best.map(([p, c]) => ({ style: labels[c], genre: '', score: Math.round((p / sum) * 1000) / 1000 }));
}
