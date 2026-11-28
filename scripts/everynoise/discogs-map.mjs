// Table de correspondance genres Every Noise → styles Discogs, pour réentraîner la dernière couche
// de Discogs-EffNet (scripts/everynoise/merge.py).
//  - automatique : un genre Every Noise qui porte le nom d'un style Discogs (casse, accents et
//    ponctuation ignorés) ; si ce nom existe dans plusieurs familles (Disco, Dub, Ska…), toutes comptent ;
//  - manuelle (MANUAL ci-dessous) : genres de même sens sous un autre nom, choisis à la main.
// Écrit data/everynoise/discogs-map.json : { "genre Every Noise": ["Famille---Style", …] }
//
//   node scripts/everynoise/discogs-map.mjs
import { readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { DATA, ROOT } from './common.mjs';

export const MANUAL = {
  'drum and bass': ['Drum n Bass'],
  'psychedelic trance': ['Psy-Trance'],
  'intelligent dance music': ['IDM'],
  'thrash metal': ['Thrash'],
  'progressive rock': ['Prog Rock'],
  'symphonic rock': ['Prog Rock'],
  'gothic rock': ['Goth Rock'],
  'glam rock': ['Glam'],
  'surf music': ['Surf'],
  'minimal techno': ['Minimal'],
  'bebop': ['Bop'],
  'jazz fusion': ['Fusion'],
  'gangster rap': ['Gangsta'],
  'conscious hip hop': ['Conscious'],
  'jazz rap': ['Jazzy Hip-Hop'],
  'chopped and screwed': ['Screw'],
  'new jack swing': ['RnB/Swing', 'Swingbeat'],
  'funeral doom': ['Funeral Doom Metal'],
  'crust punk': ['Crust'],
  'filmi': ['Bollywood'],
  'contemporary classical': ['Contemporary'],
  'impressionism': ['Impressionist'],
  'late romantic era': ['Romantic'],
  'early romantic era': ['Romantic'],
  'show tunes': ['Musical'],
  'orchestral soundtrack': ['Score'],
  'marching band': ['Marches'],
  'military band': ['Military'],
  'tribal house': ['Tribal'],
  'nu jazz': ['Future Jazz'],
  'hindustani classical': ['Hindustani'],
  'nordic folk': ['Nordic'],
  'space age pop': ['Space-Age'],
  'cha-cha-cha': ['Cha-Cha'],
  'kompa': ['Compas'],
  'son cubano': ['Son'],
  'bubblegum pop': ['Bubblegum'],
  'merseybeat': ['Beat'],
  'ethereal wave': ['Ethereal'],
  'nwobhm': ['Heavy Metal'],
  'footwork': ['Juke'],
  'instrumental hip hop': ['Instrumental'],
  'turntablism': ['Cut-up/DJ'],
  'electric blues': ['Modern Electric Blues'],
  'acousmatic': ['Musique Concrète'],
};

const fold = (s) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');

async function main() {
  const labels = JSON.parse(await readFile(join(ROOT, 'public', 'models', 'labels.json'), 'utf8'));
  const byStyle = new Map();
  for (const { genre, style } of labels) {
    const k = fold(style);
    byStyle.set(k, [...(byStyle.get(k) || []), `${genre}---${style}`]);
  }
  const genres = (await readFile(join(DATA, 'catalog.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l).genre);
  const map = {};
  for (const g of genres) if (byStyle.has(fold(g))) map[g] = byStyle.get(fold(g));
  for (const [g, styles] of Object.entries(MANUAL)) {
    if (!genres.includes(g)) throw new Error(`genre Every Noise inconnu : ${g}`);
    map[g] = styles.flatMap((s) => {
      if (!byStyle.has(fold(s))) throw new Error(`style Discogs inconnu : ${s}`);
      return byStyle.get(fold(s));
    });
  }
  await writeFile(join(DATA, 'discogs-map.json'), JSON.stringify(map, null, 1));
  const covered = new Set(Object.values(map).flat());
  console.log(`${Object.keys(map).length} genres Every Noise → ${covered.size} des ${labels.length} styles Discogs`);
}

await main();
