# GenreScope (POC)

Détection **en direct** du sous-genre musical (400 styles Discogs) à partir du micro, entièrement dans le navigateur.

## Lancer

```powershell
npm install
npm run setup   # copie ONNX Runtime + télécharge le modèle (~18 Mo)
npm start       # http://localhost:5173
```

> Sur téléphone, le micro n'est autorisé qu'en **HTTPS**. L'adresse réseau local (`http://192.168…`) ne suffit pas :
> déployez le dossier `public/` sur un hébergement HTTPS (Netlify, GitHub Pages, Cloudflare Pages…) ou passez par un tunnel HTTPS.

## Fonctionnement

```
micro → AudioWorklet (capture-worklet.js) → Worker (worker.js)
      → rééchantillonnage 16 kHz → normalisation du niveau
      → spectrogramme mel 128×96 (mel.js) → Discogs-EffNet (ONNX, WASM)
      → 400 probabilités → moyenne pondérée sur toute l'écoute + top 5 (app.js)
```

- Une analyse par seconde, sur les ~2 dernières secondes d'audio.
- `mel.js` reproduit `TensorflowInputMusiCNN` d'Essentia sans dépendre d'Essentia (AGPL). Vérification : `node scripts/check-mel.mjs`.
- `node scripts/check-model.mjs` teste le modèle hors navigateur sur un beat synthétique.

## Corrections des utilisateurs

Sur chaque carte, « Corriger » permet d'écrire jusqu'à 5 styles (suggestions parmi les 400, texte libre accepté).
La 1re fois, l'utilisateur choisit « Enregistrer et partager » ou « Enregistrer sans partager » ; il peut changer
d'avis via « Partage des corrections » en bas de l'écran (retirer l'accord vide la file d'attente).

Avec l'accord, `feedback.js` ajoute une ligne à la table Supabase `corrections` : `tags`, `predicted` (top 5),
`seconds`, `model`, `consent_version` (version du texte accepté) et l'empreinte du son (1280 valeurs du modèle
moyennées sur l'écoute, en int8 base64 : `valeur = octet signé × embedding_scale`). **Jamais d'audio.**
Une correction modifiée ajoute une nouvelle ligne avec le même `correction_id` ; la vue `latest_corrections`
garde la dernière. Ces empreintes suffisent pour entraîner une nouvelle tête de classification.

### Mise en route de Supabase

1. Crée un projet sur [supabase.com](https://supabase.com) (offre gratuite).
2. **SQL Editor** → colle le contenu de [`supabase/schema.sql`](supabase/schema.sql) → **Run**.
3. **Project Settings → API** : copie l'URL du projet et la clé publique (`anon` ou `sb_publishable_…`) dans
   `SUPABASE_URL` et `SUPABASE_KEY` en haut de `public/feedback.js`.
   Cette clé est publique par nature : elle ne permet que d'**ajouter** des corrections (ni lire, ni modifier).
   Ne mets **jamais** la clé `service_role` / `sb_secret_…` dans l'appli.
4. Lis les données depuis le tableau de bord (**Table Editor**) ou avec la clé secrète, côté entraînement.

Tant que `SUPABASE_URL` est vide, les corrections attendent sur l'appareil (200 au plus) et partent ensuite.

## Données Every Noise at Once

Pour entraîner une tête « genres Every Noise » (~6 000 genres Spotify) sur le corps Discogs-EffNet existant,
à lancer sur ta machine (le site doit être joignable) :

```powershell
npm install && npm run setup                  # modèle Discogs-EffNet nécessaire
node scripts/everynoise/fetch.mjs --per-genre 40   # catalogue : genres → extraits (p.scdn.co), ~1 page/s
node scripts/everynoise/embed.mjs             # télécharge chaque extrait, calcule son empreinte, jette l'audio
python scripts/everynoise/train.py            # tête linéaire 1280 → genres (numpy)
```

- Les trois étapes reprennent là où elles se sont arrêtées ; tout va dans `data/everynoise/` (non versionné).
  Pour un essai : `fetch.mjs --limit 50` (50 premiers genres) ou `--only "deep house,techno"`.
- `embed.mjs` traite chaque extrait de 30 s comme l'appli traite le micro (fenêtres de 2 s, niveau normalisé)
  et stocke la moyenne des 1280 valeurs, au même format que les corrections. **Aucun audio n'est conservé.**
- Les empreintes déjà calculées (55 165 extraits, ~4 h de calcul) sont versionnées dans `models/everynoise/` :
  pour reprendre sans tout recalculer, recrée `data/everynoise/` à partir de `catalog.jsonl.gz` et des
  `embeddings/part-*.jsonl.gz` concaténés en `embeddings.jsonl` (et `failed.jsonl.gz` → `failed.jsonl`).
- La dernière tête entraînée est versionnée dans `models/everynoise/` (pas encore utilisée par l'appli).
- Sortie : `data/everynoise/head/everynoise-head.bin` (poids int8) et `.json` (genres, échelles, biais, scores de validation).
- Les extraits viennent de Spotify et Every Noise n'est plus mis à jour depuis fin 2023 : une partie des liens
  peut être morte (notée dans `failed.jsonl`). Les conditions de Spotify n'autorisent pas l'usage de ses contenus
  pour entraîner des modèles : à réserver à l'expérimentation non commerciale, comme le modèle lui-même.

## Licences

- Modèle **Discogs-EffNet** (MTG-UPF) : **CC BY-NC-SA 4.0**, usage non commercial uniquement. Il faudra le remplacer pour un usage commercial.
- ONNX Runtime Web : MIT. Essentia.js n'est utilisé que pour le script de vérification, pas dans l'app.
