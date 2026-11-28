// Interface : capture micro, envoi au worker, lissage et affichage des styles.
import { DEFAULT_MODEL } from './catalog.js';
import { createStack, showTags } from './history.js';
import { consent, setConsent, share, flush, encodeEmbedding } from './feedback.js';
import { loadHead, headReady, rankGenres, decodeEmbedding, HEAD_URLS } from './everynoise.js';

const TOP_N = 5;
const MIN_CONFIDENCE = 0.08; // en dessous : « incertain »

// Pondération : un passage calme (break, intro) ou une analyse hésitante pèse moins.
const LOUDNESS_DECAY = 0.99;  // la référence de volume redescend de ~2,6 dB en 30 s
const FULL_WEIGHT_DB = -6;    // à -6 dB ou plus du volume de référence : poids plein
const ZERO_WEIGHT_DB = -15;   // à -15 dB ou moins : ignoré
const HALF_LIFE_S = 45;       // une analyse perd la moitié de son poids après 45 s
const CONFIDENT = 0.3;       // activation max à partir de laquelle la confiance est pleine
const SAVE_EVERY_MS = 5000;  // enregistrement de l'analyse en cours pendant l'écoute

const $ = (id) => document.getElementById(id);
const els = {
  family: $('family'), style: $('style'), status: $('status'),
  progress: $('progress'), progressBar: $('progressBar'),
  ranking: $('ranking'), viz: $('viz'), listen: $('listen'), listenLabel: $('listenLabel'),
  theme: $('theme'), install: $('install'), toast: $('toast'),
};

let labels = [];
let smoothed = null; // moyenne pondérée de toutes les analyses depuis le début de l'écoute
let sums = null;     // somme pondérée des activations
let embSums = null;  // somme pondérée des empreintes du son (même pondération)
let totalWeight = 0; // somme des poids
let lastRender = 0;  // instant de la dernière analyse (pour l'estompage)
let loudnessRef = 0; // volume de référence du morceau (pic avec décroissance lente)
let generation = 0;  // incrémenté à chaque écoute : les résultats d'une écoute précédente sont ignorés
let audio = null;    // { ctx, stream, node, analyser, raf, wakeLock }
const model = DEFAULT_MODEL;
let windowSeconds = 2; // durée d'audio par analyse, donnée par le worker une fois le modèle chargé
let liveTop = [];      // classement en direct [{ style, genre, score }]
let session = null;    // écoute en cours : { start, entry, lastSave }
let liveEntry = null;  // analyse montrée par la carte en direct (reste après « Arrêter »)
let view = (() => { try { return localStorage.getItem('ranking-view') === 'everynoise' ? 'everynoise' : 'discogs'; } catch { return 'discogs'; } })();
let shownEntry = null; // analyse de la carte du dessus (null : écoute en direct)

// Pile de cartes : direct + analyses enregistrées. Le classement suit la carte du dessus.
const stack = createStack({
  root: $('stack'),
  liveCard: $('liveCard'),
  onShow: (entry) => showRanking(entry),
  onDelete: (restore) => toast('Analyse supprimée', restore),
  onFix: (entry) => openFix(entry),
});

const worker = new Worker('./worker.js', { type: 'module' });
worker.onmessage = ({ data }) => {
  if ('gen' in data && data.gen !== generation) return;
  switch (data.type) {
    case 'progress':
      els.progressBar.style.width = `${Math.round(data.value * 100)}%`;
      els.status.textContent = `Chargement du modèle… ${Math.round(data.value * 100)} %`;
      break;
    case 'ready':
      windowSeconds = data.seconds;
      els.progress.classList.add('hidden');
      els.status.textContent = 'Appuie sur « Écouter » près d\'une source musicale';
      els.listen.disabled = false;
      cacheForOffline();
      break;
    case 'silence':
      if (audio) {
        loudnessRef *= LOUDNESS_DECAY;
        els.status.textContent = smoothed
          ? 'Passage calme : résultat conservé'
          : 'Trop calme : approche le téléphone de la musique';
      }
      break;
    case 'prediction':
      if (audio) render(data.activations, data.embedding, data.rms, data.ms);
      break;
    case 'error':
      els.status.textContent = `Erreur : ${data.message}`;
      break;
  }
};

fetch('./models/labels.json').then((r) => r.json()).then((l) => { labels = l; fillStyleList(); });
worker.postMessage({ type: 'load', model });

$('modelLink').textContent = model.name;
try { localStorage.removeItem('model'); } catch { /* ancien choix du menu caché, retiré */ }

/** Poids (0 à 1) d'une analyse selon son volume relatif et la confiance du modèle. */
function weightOf(activations, rms) {
  loudnessRef = Math.max(rms, loudnessRef * LOUDNESS_DECAY);
  const db = 20 * Math.log10(rms / loudnessRef);
  const energy = Math.min(1, Math.max(0, (db - ZERO_WEIGHT_DB) / (FULL_WEIGHT_DB - ZERO_WEIGHT_DB)));
  let max = 0;
  for (const v of activations) if (v > max) max = v;
  const confidence = Math.min(1, Math.max(0.1, max / CONFIDENT));
  return energy * confidence;
}

function render(activations, embedding, rms, ms) {
  const weight = weightOf(activations, rms);
  // Moyenne pondérée glissante : chaque analyse compte selon son poids, et les plus anciennes
  // s'estompent progressivement (demi-vie HALF_LIFE_S), ce qui efface peu à peu le début d'un
  // morceau quand on passe au suivant. Un passage calme (poids ~0) ne modifie presque rien.
  const now = performance.now();
  const decay = lastRender ? Math.pow(0.5, (now - lastRender) / 1000 / HALF_LIFE_S) : 1;
  lastRender = now;
  if (!sums) sums = new Float64Array(activations.length);
  for (let i = 0; i < sums.length; i++) sums[i] = sums[i] * decay + weight * activations[i];
  totalWeight = totalWeight * decay + weight;
  if (embedding) {
    if (!embSums) embSums = new Float64Array(embedding.length);
    for (let i = 0; i < embSums.length; i++) embSums[i] = embSums[i] * decay + weight * embedding[i];
  }
  if (totalWeight < 1e-6) return;
  if (!smoothed) smoothed = new Float32Array(activations.length);
  for (let i = 0; i < smoothed.length; i++) smoothed[i] = sums[i] / totalWeight;

  const top = Array.from(smoothed, (v, i) => [v, i]).sort((a, b) => b[0] - a[0]).slice(0, TOP_N);
  const [bestScore, bestIdx] = top[0];
  const best = labels[bestIdx];

  if (bestScore < MIN_CONFIDENCE) {
    els.family.textContent = '';
    els.style.textContent = 'Incertain…';
  } else {
    els.family.textContent = best.genre;
    els.style.textContent = best.style;
  }
  els.status.textContent = weight < 0.25
    ? 'Passage calme : résultat conservé'
    : 'Analyse en direct';

  liveTop = top.map(([v, i]) => ({ style: labels[i].style, genre: labels[i].genre, score: Math.round(v * 1000) / 1000 }));
  if (stack.isLive()) showRanking(null);
  record(bestScore >= MIN_CONFIDENCE);
}

/** Enregistre l'écoute en cours dans l'historique (créée au premier résultat sûr). */
function record(confident) {
  if (!session || (!session.entry && !confident)) return;
  const now = Date.now();
  const embedding = embSums && encodeEmbedding(Array.from(embSums, (v) => v / totalWeight));
  if (!session.entry) {
    session.entry = { id: session.start, start: session.start, end: now, top: liveTop, embedding };
    liveEntry = session.entry;
    stack.upsert(session.entry);
    stack.setLive(session.entry.id);
    showLiveFix();
  } else if (confident) {
    session.entry.end = now;
    session.entry.top = liveTop;
    session.entry.embedding = embedding;
    stack.upsert(session.entry);
  }
  if (now - session.lastSave > SAVE_EVERY_MS) { session.lastSave = now; stack.save(); }
}

// --- Classement : styles Discogs (sortie du modèle) ou genres Every Noise (tête sur l'empreinte) ---

function rankingNote(text) {
  return Object.assign(document.createElement('li'), { className: 'note', textContent: text });
}

/** Classement de la carte du dessus, selon la vue choisie. */
function showRanking(entry) {
  shownEntry = entry;
  if (view === 'discogs') return renderRanking(entry ? entry.top : liveTop);
  if (!entry && !liveTop.length) return els.ranking.replaceChildren(); // pas encore de résultat
  if (!headReady()) {
    els.ranking.replaceChildren(rankingNote('Chargement des genres Every Noise…'));
    loadHead().then(() => {
      showRanking(shownEntry);
      // Gardés pour le hors-ligne dès la 1re fois (le service worker ne contrôle peut-être pas encore la page)
      navigator.serviceWorker?.ready.then((reg) => reg.active?.postMessage({
        type: 'cache-assets', urls: HEAD_URLS.map((u) => new URL(u, location.href).href) }));
    }, (err) => { if (view === 'everynoise') els.ranking.replaceChildren(rankingNote(`Erreur : ${err.message}`)); });
    return;
  }
  const vec = entry ? decodeEmbedding(entry.embedding)
    : embSums && totalWeight > 1e-6 ? Float32Array.from(embSums, (v) => v / totalWeight) : null;
  if (!vec) return els.ranking.replaceChildren(rankingNote('Pas d\'empreinte du son pour cette analyse'));
  renderRanking(rankGenres(vec, TOP_N));
}

function setView(v) {
  view = v;
  try { localStorage.setItem('ranking-view', v); } catch { /* stockage indisponible */ }
  for (const b of document.querySelectorAll('#viewSwitch button')) b.setAttribute('aria-pressed', String(b.dataset.view === v));
  showRanking(shownEntry);
}
for (const b of document.querySelectorAll('#viewSwitch button')) b.addEventListener('click', () => setView(b.dataset.view));
setView(view);

// Discogs : activations indépendantes (sigmoïdes), % = confiance du modèle.
// Every Noise : probabilités (softmax sur 6 288 genres). Barre relative au 1er.
function renderRanking(top) {
  const bestScore = top[0]?.score || 1;
  els.ranking.replaceChildren(...top.map(({ style, genre, score }) => {
    const li = document.createElement('li');
    const pct = Math.round(score * 100);
    const width = Math.round((score / bestScore) * 100);
    li.innerHTML = `<span class="pct">${pct} %</span><div class="bar"><div style="width:${width}%"></div></div>`;
    const name = Object.assign(document.createElement('span'), { className: 'name' });
    name.append(style);
    if (genre) name.append(Object.assign(document.createElement('small'), { textContent: genre }));
    li.prepend(name);
    return li;
  }));
}

/** Efface les résultats affichés et l'historique de lissage. */
function resetResults() {
  smoothed = null;
  sums = null;
  embSums = null;
  liveEntry = null;
  showLiveFix();
  totalWeight = 0;
  lastRender = 0;
  loudnessRef = 0;
  els.family.textContent = '';
  els.style.textContent = 'Écoute…';
  liveTop = [];
  els.ranking.replaceChildren();
  $('about').hidden = true; // la description laisse la place aux résultats
}

async function start() {
  els.listen.disabled = true;
  generation++;
  stack.goLive();
  stack.setLive(null); // l'écoute précédente rejoint la pile
  resetResults();
  session = { start: Date.now(), entry: null, lastSave: 0 };
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    const ctx = new AudioContext();
    await ctx.audioWorklet.addModule('./capture-worklet.js');
    const source = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, 'capture', { numberOfOutputs: 0 });
    const analyser = Object.assign(ctx.createAnalyser(), { fftSize: 256, smoothingTimeConstant: 0.7 });
    source.connect(node);
    source.connect(analyser);
    await ctx.resume();

    const { port1, port2 } = new MessageChannel();
    node.port.postMessage({ port: port1 }, [port1]);
    worker.postMessage({ type: 'start', sampleRate: ctx.sampleRate, port: port2, gen: generation }, [port2]);

    let wakeLock = null;
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* facultatif */ }

    audio = { ctx, stream, node, analyser, wakeLock, raf: 0 };
    els.listen.setAttribute('aria-pressed', 'true');
    els.listenLabel.textContent = 'Arrêter';
    els.status.textContent = `Premier résultat dans ~${Math.round(windowSeconds)} s`;
    els.viz.hidden = false;
    drawViz();
  } catch (err) {
    session = null;
    els.style.textContent = 'Prêt à écouter';
    els.status.textContent = err.name === 'NotAllowedError'
      ? 'Accès au micro refusé : autorise-le dans les réglages du navigateur'
      : `Impossible d'accéder au micro : ${err.message}`;
  } finally {
    els.listen.disabled = false;
  }
}

function stop() {
  if (!audio) return;
  cancelAnimationFrame(audio.raf);
  audio.stream.getTracks().forEach((t) => t.stop());
  audio.node.disconnect();
  audio.ctx.close();
  audio.wakeLock?.release().catch(() => {});
  audio = null;
  els.listen.setAttribute('aria-pressed', 'false');
  els.listenLabel.textContent = 'Écouter';
  els.status.textContent = session?.entry && stack.hasPast()
    ? 'Enregistré · glisse la carte pour voir l\'historique'
    : session?.entry ? 'Enregistré · réappuie pour analyser un autre morceau'
    : 'En pause · réappuie pour analyser un autre morceau';
  stack.save();
  // L'analyse est terminée : si elle a été corrigée pendant l'écoute, on partage la version finale
  if (session?.entry?.correction) share(session.entry, model);
  session = null;
  els.viz.hidden = true;
}

// --- Correction d'une analyse ---------------------------------------------------
// L'utilisateur écrit les styles qu'il entend (plusieurs possibles, même hors des 400).
// La 1re fois, on lui demande s'il accepte de partager ses corrections pour entraîner le modèle.
const MAX_TAGS = 5;
const TAG_HINT = 'Écris un style puis Entrée ou virgule. Jusqu\'à 5 styles, même hors des 400 connus.';
const fix = {
  dialog: $('fixDialog'), form: $('fixForm'), predicted: $('fixPredicted'),
  field: $('tagField'), list: $('tagList'), input: $('tagInput'), hint: $('tagHint'),
  ask: $('consentAsk'), state: $('consentState'),
  actions: $('fixActions'), actionsAsk: $('fixActionsAsk'),
};
let fixEntry = null;
let tags = [];

const CONSENT_TEXT = 'Tes corrections peuvent servir à entraîner le modèle. Seraient envoyés : les styles que tu as '
  + 'écrits, la proposition du modèle et une empreinte numérique du son (1280 nombres calculés par le modèle). '
  + 'Jamais l\'enregistrement : impossible de réécouter le morceau à partir de l\'empreinte. Aucun compte, aucun '
  + 'identifiant. Tu peux changer d\'avis à tout moment, en bas de l\'écran.';
document.querySelectorAll('.consent-what').forEach((p) => { p.textContent = CONSENT_TEXT; });

function fillStyleList() {
  const names = [...new Set(labels.map((l) => l.style))].sort((a, b) => a.localeCompare(b, 'fr'));
  $('styleList').replaceChildren(...names.map((n) => Object.assign(document.createElement('option'), { value: n })));
}

/** Bouton « Corriger » de la carte en direct : dès qu'il y a un résultat. */
function showLiveFix() {
  $('liveFix').hidden = !liveEntry;
  showTags($('liveTags'), liveEntry);
}
$('liveFix').addEventListener('click', () => liveEntry && openFix(liveEntry));

/** Orthographe des 400 styles connus si le texte en est un (casse et espaces ignorés). */
function canonical(text) {
  const t = text.trim().replace(/\s+/g, ' ');
  const known = labels.find((l) => l.style.toLowerCase() === t.toLowerCase());
  return known ? known.style : t;
}

function renderTags() {
  fix.list.replaceChildren(...tags.map((tag, i) => {
    const li = document.createElement('li');
    li.append(tag);
    const del = Object.assign(document.createElement('button'), { type: 'button', textContent: '×' });
    del.setAttribute('aria-label', `Retirer ${tag}`);
    del.addEventListener('click', () => { tags.splice(i, 1); renderTags(); fix.input.focus(); });
    li.append(del);
    return li;
  }));
  const full = tags.length >= MAX_TAGS;
  fix.input.disabled = full;
  fix.input.placeholder = full ? '' : tags.length ? 'Un autre style ?' : 'Ex. : Deep House';
  fix.hint.textContent = full ? `${MAX_TAGS} styles maximum.` : TAG_HINT;
}

/** Ajoute le texte en cours de saisie comme style. */
function addTag() {
  const tag = canonical(fix.input.value.replace(/,/g, ''));
  fix.input.value = '';
  if (!tag || tags.length >= MAX_TAGS) return;
  if (!tags.some((t) => t.toLowerCase() === tag.toLowerCase())) tags.push(tag);
  renderTags();
}

fix.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ',') {
    if (!fix.input.value.trim()) return; // Entrée sur un champ vide : enregistre
    e.preventDefault();
    addTag();
  } else if (e.key === 'Backspace' && !fix.input.value && tags.length) {
    tags.pop();
    renderTags();
  }
});
// Virgule tapée au clavier mobile (keydown peu fiable) ou style choisi dans la liste de suggestions
fix.input.addEventListener('input', (e) => {
  if (fix.input.value.includes(',')) addTag();
  else if ((e.inputType === 'insertReplacementText' || !e.inputType) && labels.some((l) => l.style === fix.input.value)) addTag();
});
fix.field.addEventListener('click', (e) => { if (e.target === fix.field || e.target === fix.list) fix.input.focus(); });

/** Phrase rappelant le choix de partage (avec un lien « Modifier » dans la fenêtre de correction). */
function showConsentState(el, withChange) {
  const c = consent();
  el.hidden = !c;
  el.replaceChildren(c === 'yes'
    ? 'Tes corrections sont partagées anonymement pour améliorer le modèle. '
    : 'Tes corrections restent sur ton appareil. ');
  if (withChange) {
    const change = Object.assign(document.createElement('button'), { type: 'button', className: 'linklike', textContent: 'Modifier' });
    change.addEventListener('click', openShare);
    el.append(change);
  }
}

function openFix(entry) {
  if (!entry) return;
  fixEntry = entry;
  tags = [...(entry.correction?.tags || [])];
  fix.predicted.textContent = `${entry.top[0].style} (${entry.top[0].genre})`;
  fix.input.value = '';
  renderTags();
  const ask = consent() === null;
  fix.ask.hidden = !ask;
  fix.actions.hidden = ask;
  fix.actionsAsk.hidden = !ask;
  showConsentState(fix.state, true);
  fix.dialog.showModal();
  fix.input.focus();
}

$('fixCancel').addEventListener('click', () => fix.dialog.close());
fix.form.addEventListener('submit', (e) => {
  const choice = e.submitter?.value || 'save';
  if (fix.input.value.trim()) addTag();
  if (!tags.length) {
    e.preventDefault();
    fix.hint.textContent = 'Écris au moins un style.';
    fix.input.focus();
    return;
  }
  if (choice === 'share') setConsent('yes');
  else if (choice === 'private') setConsent('no');

  const entry = fixEntry;
  entry.correction = { id: entry.correction?.id || newId(), tags: [...tags], at: Date.now() };
  stack.upsert(entry);
  stack.save();
  stack.refresh(entry);
  if (entry === liveEntry) showLiveFix();
  // Pendant l'écoute, l'analyse évolue encore : on partagera la version finale à l'arrêt
  if (entry !== session?.entry) share(entry, model);
  toast(consent() === 'yes' ? 'Correction enregistrée, merci de la partager !' : 'Correction enregistrée');
});

function newId() {
  try { return crypto.randomUUID(); } catch { return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`; }
}

// --- Accord pour le partage (modifiable depuis le bas de l'écran) -----------------
const shareDialog = $('shareDialog');
function openShare() {
  showConsentState($('shareState'), false);
  shareDialog.returnValue = '';
  shareDialog.showModal();
}
$('shareSettings').addEventListener('click', openShare);
shareDialog.addEventListener('close', () => {
  const v = shareDialog.returnValue;
  if (v !== 'yes' && v !== 'no') return;
  if (v !== consent()) toast(v === 'yes' ? 'Tes corrections seront partagées, merci !' : 'Tes corrections ne seront plus partagées');
  setConsent(v);
  if (fix.dialog.open) {
    // Choix fait depuis la fenêtre de correction : on passe au bouton « Enregistrer » simple
    fix.ask.hidden = true;
    fix.actions.hidden = false;
    fix.actionsAsk.hidden = true;
    showConsentState(fix.state, true);
  }
});
// Toucher le fond ferme la fenêtre
for (const d of [fix.dialog, shareDialog]) {
  d.addEventListener('click', (e) => {
    if (e.target !== d) return;
    const r = d.getBoundingClientRect(); // la marge intérieure de la fenêtre ne compte pas
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) d.close();
  });
}
flush();

function drawViz() {
  const canvas = els.viz;
  const c = canvas.getContext('2d');
  const data = new Uint8Array(audio.analyser.frequencyBinCount);
  const loop = () => {
    if (!audio) return;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth * dpr, h = canvas.clientHeight * dpr;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    audio.analyser.getByteFrequencyData(data);
    c.clearRect(0, 0, w, h);
    const bars = 48, gap = 2 * dpr, bw = (w - gap * (bars - 1)) / bars;
    // Barres roses (comme le logo) ; couleur relue à chaque image : suit le mode nuit
    c.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--pink').trim();
    for (let i = 0; i < bars; i++) {
      const v = data[Math.floor((i / bars) ** 1.6 * data.length)] / 255;
      const bh = Math.max(3 * dpr, v * (h - 8 * dpr));
      c.fillRect(i * (bw + gap), h - bh, bw, bh);
    }
    audio.raf = requestAnimationFrame(loop);
  };
  loop();
}

// --- Thème clair / sombre ---------------------------------------------------
// Clair par défaut, quel que soit le réglage du système ; le choix du bouton est mémorisé.
function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}
function applyTheme() {
  const theme = currentTheme();
  els.theme.setAttribute('aria-label', theme === 'dark' ? 'Passer en mode clair' : 'Passer en mode nuit');
  els.theme.textContent = theme === 'dark' ? '☀' : '☾';
  document.querySelector('meta[name="theme-color"]').content = theme === 'dark' ? '#2b2a36' : '#fff4e0';
}
els.theme.addEventListener('click', () => {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('theme', next); } catch { /* stockage indisponible */ }
  applyTheme();
});
applyTheme();

// --- Service worker : installation comme appli + fonctionnement hors ligne ---
const OFFLINE_ASSETS = [
  model.file, './models/labels.json',
  './vendor/ort.wasm.min.mjs', './vendor/ort-wasm-simd.wasm',
];
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => { /* facultatif */ });
}
/** Demande au service worker de garder le modèle en cache (dès la 1re visite),
 *  puis affiche « fonctionne hors ligne » une fois que tout y est vraiment. */
function cacheForOffline() {
  const urls = OFFLINE_ASSETS.map((u) => new URL(u, location.href).href);
  navigator.serviceWorker?.ready.then(async (reg) => {
    reg.active?.postMessage({ type: 'cache-assets', urls });
    for (let i = 0; i < 20; i++) {
      try {
        const cache = await caches.open('genrescope-assets-v2');
        const hits = await Promise.all(urls.map((u) => cache.match(u)));
        if (hits.every(Boolean)) { $('offline').hidden = false; return; }
      } catch { return; }
      await new Promise((r) => setTimeout(r, 1000));
    }
  });
}

// --- Bouton d'installation ---------------------------------------------------
let installPrompt = null;
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// --- Message temporaire, en bas de l'écran ------------------------------------
// Toucher le message ou le faire glisser (côté ou bas) le ferme ; « Annuler » lance l'action.
let toastTimer = 0;
function toast(text, action = null) {
  const t = els.toast;
  const msg = Object.assign(document.createElement('span'), { textContent: text });
  t.replaceChildren(msg);
  if (action) {
    const undo = Object.assign(document.createElement('button'), { type: 'button', className: 'toast-action', textContent: 'Annuler' });
    undo.addEventListener('click', (e) => { e.stopPropagation(); hideToast(); action(); });
    t.append(undo);
  }
  // Juste au-dessus du bouton Écouter, quelle que soit la hauteur de l'écran
  t.style.bottom = `${Math.max(16, innerHeight - els.listen.getBoundingClientRect().top + 16)}px`;
  t.style.transition = 'none';
  t.style.transform = '';
  t.style.opacity = '';
  t.hidden = false;
  t.classList.remove('show');
  void t.offsetWidth;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, action ? 6000 : 8000);
}
/** Ferme le message en le faisant sortir (dx, dy : direction du geste). */
function hideToast(dx = 0, dy = 1) {
  const t = els.toast;
  clearTimeout(toastTimer);
  if (t.hidden) return;
  t.style.transition = '';
  t.style.transform = Math.abs(dx) > Math.abs(dy)
    ? `translateX(${Math.sign(dx) * 120}%)`
    : 'translateY(150%)';
  t.style.opacity = '0';
  setTimeout(() => { if (t.style.opacity === '0') t.hidden = true; }, 250);
}
{
  let drag = null;
  els.toast.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), dx: 0, dy: 0, moved: false };
    try { els.toast.setPointerCapture(e.pointerId); } catch { /* pointeur déjà relâché */ }
    els.toast.style.transition = 'none';
    clearTimeout(toastTimer); // ne disparaît pas pendant qu'on le tient
  });
  els.toast.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag.dx = e.clientX - drag.x;
    drag.dy = Math.max(0, e.clientY - drag.y); // vers le bas seulement
    if (Math.hypot(drag.dx, drag.dy) > 6) drag.moved = true;
    const dist = Math.abs(drag.dx) > drag.dy ? drag.dx : drag.dy;
    els.toast.style.transform = Math.abs(drag.dx) > drag.dy ? `translateX(${dist}px)` : `translateY(${dist}px)`;
    els.toast.style.opacity = String(Math.max(0.2, 1 - Math.abs(dist) / 200));
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const { dx, dy, moved, t } = drag;
    drag = null;
    const dist = Math.max(Math.abs(dx), dy);
    const fast = dist / (performance.now() - t) > 0.4 && dist > 20;
    if (!moved && e.type === 'pointerup') hideToast(0, 1);                    // simple toucher
    else if (e.type === 'pointerup' && (dist > 60 || fast)) hideToast(dx, dy); // glissé assez loin
    else {                                                                     // revient en place
      els.toast.style.transition = '';
      els.toast.style.transform = '';
      els.toast.style.opacity = '';
      toastTimer = setTimeout(hideToast, 4000);
    }
  };
  els.toast.addEventListener('pointerup', end);
  els.toast.addEventListener('pointercancel', end);
}

// Chrome / Edge / Android : le navigateur fournit l'invite d'installation
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  els.install.hidden = false;
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  els.install.hidden = true;
});
// iPhone / iPad : pas d'invite automatique, on affiche la marche à suivre
if (isIOS && !isStandalone()) els.install.hidden = false;

els.install.addEventListener('click', async () => {
  if (installPrompt) {
    installPrompt.prompt();
    const { outcome } = await installPrompt.userChoice;
    if (outcome === 'accepted') els.install.hidden = true;
    installPrompt = null;
  } else if (isIOS) {
    toast('Pour installer : touche le bouton Partager ⬆︎ de Safari, puis « Sur l\'écran d\'accueil ».');
  }
});

els.listen.addEventListener('click', () => (audio ? stop() : start()));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') stack.save(); // l'appli peut être fermée sans « Arrêter »
  // Le wake lock est libéré quand l'onglet passe en arrière-plan : on le redemande au retour.
  if (audio && document.visibilityState === 'visible' && navigator.wakeLock) {
    navigator.wakeLock.request('screen').then((l) => { audio.wakeLock = l; }).catch(() => {});
  }
});
