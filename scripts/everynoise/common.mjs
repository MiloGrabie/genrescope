// Outils partagés par les scripts Every Noise.
import { fileURLToPath } from 'url';
import { join } from 'path';

export const BASE = 'https://everynoise.com';
export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const DATA = join(ROOT, 'data', 'everynoise');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** --nom valeur (ou --nom=valeur) sur la ligne de commande. */
export function arg(name, fallback) {
  const argv = process.argv;
  const i = argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i < 0) return fallback;
  return argv[i].includes('=') ? argv[i].split('=').slice(1).join('=') : argv[i + 1];
}

/** fetch avec délai et nouvelles tentatives ; une 404 échoue tout de suite (extrait retiré). */
export async function fetchRetry(url, tries = 4, timeoutMs = 60_000) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'genrescope-dataset/0.1' } });
      if (res.status === 404 || res.status === 403) throw Object.assign(new Error(`HTTP ${res.status}`), { final: true });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (err.final || i >= tries) throw new Error(`${url} : ${err.cause?.code || err.message}`);
      await sleep(i * 3000);
    }
  }
}
