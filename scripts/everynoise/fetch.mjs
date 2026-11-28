// Étape 1 : catalogue des extraits d'Every Noise at Once (everynoise.com).
//
// Lit la carte des genres (page d'accueil), puis la page de chaque genre (engenremap-….html),
// où chaque artiste est un bloc <div preview_url="https://p.scdn.co/mp3-preview/…">.
// Écrit data/everynoise/catalog.jsonl : une ligne par genre
//   { genre, slug, samples: [{ artist, title, url }] }
// Reprend là où il s'est arrêté : les genres déjà présents dans le fichier sont sautés.
//
//   node scripts/everynoise/fetch.mjs [--limit 200] [--per-genre 40] [--only "deep house,techno"] [--delay 1000]
//
// Aucun audio n'est téléchargé ici (voir embed.mjs).
import { mkdir, readFile, appendFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { arg, BASE, DATA, fetchRetry, sleep } from './common.mjs';

const LIMIT = Number(arg('limit', Infinity));
const PER_GENRE = Number(arg('per-genre', 40));
const DELAY = Number(arg('delay', 1000)); // politesse envers le site (hébergé par une seule personne)
const ONLY = arg('only', '') ? arg('only').split(',').map((s) => s.trim().toLowerCase()) : null;

const decode = (s) => s
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&raquo;/g, '»').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&amp;/g, '&');
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? decode(m[1] ?? m[2] ?? m[3]) : null;
};

/** Tous les blocs <div …>texte<a href=…> de la page : { attrs, text, href }. */
function items(html) {
  const out = [];
  const re = /<div\b([^>]*)>([^<]*)(?:<a\b([^>]*)>)?/gi;
  for (let m; (m = re.exec(html));) {
    const tag = ' ' + m[1];
    out.push({ tag, text: decode(m[2]).trim(), href: m[3] ? attr(' ' + m[3], 'href') : null });
  }
  return out;
}

/** Page d'accueil → genres { genre, slug }. */
export function parseGenres(html) {
  const seen = new Set();
  const genres = [];
  for (const it of items(html)) {
    const slug = it.href?.match(/engenremap-([^"'/]+)\.html/)?.[1];
    if (!slug || !it.text || seen.has(slug)) continue;
    seen.add(slug);
    genres.push({ genre: it.text, slug });
  }
  return genres;
}

/** Page d'un genre → extraits { artist, title, url } (les liens vers d'autres genres sont ignorés). */
export function parseSamples(html) {
  const seen = new Set();
  const samples = [];
  for (const it of items(html)) {
    const url = attr(it.tag, 'preview_url');
    if (!url || !/^https:\/\/p\.scdn\.co\//.test(url) || seen.has(url)) continue;
    if (it.href && /engenremap-/.test(it.href)) continue;
    seen.add(url);
    // title="e.g. Artiste "Titre"" : on garde le titre du morceau quand il est là
    const title = attr(it.tag, 'title')?.match(/"(.*)"\s*$/)?.[1] ?? null;
    samples.push({ artist: it.text, title, url });
  }
  return samples;
}

async function main() {
  await mkdir(DATA, { recursive: true });
  const file = join(DATA, 'catalog.jsonl');
  const done = new Set();
  try {
    for (const line of (await readFile(file, 'utf8')).split('\n')) if (line) done.add(JSON.parse(line).slug);
  } catch { /* premier lancement */ }

  console.log('lecture de la carte des genres…');
  const home = (await fetchRetry(BASE + '/')).toString('utf8');
  let genres = parseGenres(home);
  if (!genres.length) throw new Error('Aucun genre trouvé sur la page d\'accueil : la structure du site a peut-être changé.');
  await writeFile(join(DATA, 'genres.json'), JSON.stringify(genres));
  if (ONLY) genres = genres.filter((g) => ONLY.includes(g.genre.toLowerCase()));
  genres = genres.slice(0, LIMIT);
  console.log(`${genres.length} genres à traiter, ${done.size} déjà dans le catalogue`);

  let n = 0, total = 0;
  for (const g of genres) {
    n++;
    if (done.has(g.slug)) continue;
    try {
      const html = (await fetchRetry(`${BASE}/engenremap-${encodeURIComponent(g.slug)}.html`)).toString('utf8');
      const samples = parseSamples(html).slice(0, PER_GENRE);
      total += samples.length;
      await appendFile(file, JSON.stringify({ ...g, samples }) + '\n');
      console.log(`[${n}/${genres.length}] ${g.genre} : ${samples.length} extraits`);
    } catch (err) {
      console.warn(`[${n}/${genres.length}] ${g.genre} : ${err.message} (sera retenté au prochain lancement)`);
    }
    await sleep(DELAY);
  }
  console.log(`OK : ${total} nouveaux extraits. Étape suivante : node scripts/everynoise/embed.mjs`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
