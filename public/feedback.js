// Corrections proposées par l'utilisateur et partage (avec son accord) pour entraîner le modèle.
//
// Ce qui est envoyé, seulement si l'utilisateur a accepté : les styles qu'il a écrits, le top 5
// du modèle, la durée d'écoute et l'empreinte du son (embedding de 1280 nombres produit par le
// modèle, moyenné sur l'écoute). Jamais d'audio : on ne peut pas réécouter un morceau à partir
// de l'empreinte. Aucun identifiant de personne ni d'appareil.
//
// Les corrections sont ajoutées à la table « corrections » d'un projet Supabase (voir
// supabase/schema.sql). Tant que SUPABASE_URL est vide, elles attendent sur l'appareil.

/** Projet Supabase : Project Settings → API. Vide : rien n'est envoyé. */
export const SUPABASE_URL = 'https://phijjuhhvkncptsjqtmf.supabase.co';
/** Clé publique « publishable » (jamais la clé secrète). Elle ne permet que l'ajout. */
export const SUPABASE_KEY = 'sb_publishable_ZP1UGxnvUgHpK9gLzgIcBQ_VPRHGKA9';

const CONSENT_KEY = 'share-consent'; // { value: 'yes' | 'no', version, at }
const QUEUE_KEY = 'feedback-queue';
export const CONSENT_VERSION = 1;    // à incrémenter si ce qui est envoyé change : on redemande l'accord
const MAX_QUEUE = 200;

const read = (key) => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };
const write = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* stockage plein ou indisponible */ } };

/** 'yes', 'no' ou null (jamais demandé, ou demandé pour une version précédente). */
export function consent() {
  const c = read(CONSENT_KEY);
  return c && c.version === CONSENT_VERSION && (c.value === 'yes' || c.value === 'no') ? c.value : null;
}

export function setConsent(value) {
  write(CONSENT_KEY, { value, version: CONSENT_VERSION, at: Date.now() });
  if (value === 'yes') flush();
  else write(QUEUE_KEY, []); // accord retiré : ce qui n'est pas encore parti ne partira pas
}

// --- Empreinte du son ---------------------------------------------------------
// Stockée en entiers 8 bits (1280 octets, ~1,7 Ko en base64) pour tenir dans l'historique.
export function encodeEmbedding(vec) {
  let max = 0;
  for (const v of vec) max = Math.max(max, Math.abs(v));
  const scale = max / 127 || 1;
  const bytes = new Int8Array(vec.length);
  for (let i = 0; i < vec.length; i++) bytes[i] = Math.round(vec[i] / scale);
  let bin = '';
  for (const b of new Uint8Array(bytes.buffer)) bin += String.fromCharCode(b);
  return { q: btoa(bin), scale };
}

// --- File d'attente -------------------------------------------------------------
/** Prépare une correction ; elle n'est mise en file d'attente que si l'utilisateur a accepté. */
export function share(entry, model) {
  if (consent() !== 'yes' || !entry.correction) return;
  const item = {
    v: 1,
    id: entry.correction.id,                 // même id si la correction est modifiée : le serveur garde la dernière
    consent: CONSENT_VERSION,
    model: model.id,
    tags: entry.correction.tags,
    predicted: entry.top.map(({ style, genre, score }) => ({ style, genre, score })),
    seconds: Math.round((entry.end - entry.start) / 1000),
    embedding: entry.embedding || null,
    at: entry.correction.at,
  };
  const queue = (read(QUEUE_KEY) || []).filter((q) => q.id !== item.id);
  queue.push(item);
  write(QUEUE_KEY, queue.slice(-MAX_QUEUE));
  flush();
}

/** Ligne de la table « corrections » (colonnes de supabase/schema.sql). */
const toRow = (item) => ({
  correction_id: item.id,
  created_at: new Date(item.at).toISOString(),
  payload_version: item.v,
  consent_version: item.consent,
  model: item.model,
  tags: item.tags,
  predicted: item.predicted,
  seconds: item.seconds,
  embedding_q: item.embedding?.q ?? null,
  embedding_scale: item.embedding?.scale ?? null,
});

let flushing = false;
/** Envoie les corrections en attente, une par une. */
export async function flush() {
  if (flushing || !SUPABASE_URL || !SUPABASE_KEY || consent() !== 'yes' || !navigator.onLine) return;
  flushing = true;
  try {
    for (;;) {
      const item = (read(QUEUE_KEY) || [])[0];
      if (!item) break;
      const res = await fetch(`${SUPABASE_URL}/rest/v1/corrections`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: SUPABASE_KEY,
          // Ancienne clé anon (JWT « eyJ… ») : à répéter ici ; nouvelle clé sb_publishable_… : apikey suffit
          ...(SUPABASE_KEY.startsWith('eyJ') && { Authorization: `Bearer ${SUPABASE_KEY}` }),
          Prefer: 'return=minimal',  // la clé anon n'a pas le droit de relire la ligne
        },
        body: JSON.stringify(toRow(item)),
      });
      // Erreur serveur, clé refusée, table absente ou trop de requêtes : on garde la file et on réessaiera.
      if (res.status >= 500 || [401, 403, 404, 429].includes(res.status)) break;
      // Envoyée, ou refusée par les garde-fous de la table (400) : inutile de la renvoyer.
      write(QUEUE_KEY, (read(QUEUE_KEY) || []).filter((q) => q.id !== item.id || q.at !== item.at));
    }
  } catch { /* hors ligne ou serveur injoignable : on réessaiera */ }
  finally { flushing = false; }
}

window.addEventListener('online', flush);
