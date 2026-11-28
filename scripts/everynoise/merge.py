"""Étape 4 : fusion — réentraîne la dernière couche de Discogs-EffNet avec les extraits Every Noise.

La couche (1280 → 400 styles, puis sigmoïde) prend en entrée exactement l'empreinte « embeddings »
calculée par embed.mjs. On part de ses poids d'origine et on la réentraîne sur les extraits des
genres Every Noise reliés à un style Discogs (data/everynoise/discogs-map.json, voir discogs-map.mjs) :
  - cible de chaque extrait = prédiction du modèle d'origine, sauf le(s) style(s) du genre mis à 1 :
    le modèle apprend « ce morceau est aussi du X » sans désapprendre le reste ;
  - pénalité sur l'écart aux poids d'origine (--keep) : le modèle reste d'abord Discogs ;
  - ancres (--anchor) : des extraits des autres genres, avec pour cible la prédiction d'origine
    seule, pour que la musique hors des genres reliés garde son classement.

Évaluation sur 10 % des extraits jamais vus (même découpage que train.py) :
  - rang du bon style avant/après (top-1, top-5) ;
  - stabilité : sur les extraits des genres NON reliés (jamais vus), part dont le 1er style ne change
    pas, et part dont le nouveau 1er style était déjà dans le top 3 d'origine.

Sortie : data/everynoise/merged/discogs-effnet-everynoise.onnx (même modèle, dernière couche remplacée)
et merged/report.json.

    python scripts/everynoise/merge.py [--keep 0.01] [--pos-weight 1] [--anchor 10000] [--epochs 300] [--sweep]
Dépendances : numpy, onnx.
"""
import argparse
import base64
import hashlib
import json
import pathlib

import numpy as np
import onnx
from onnx import numpy_helper

ROOT = pathlib.Path(__file__).resolve().parents[2]
DATA = ROOT / "data" / "everynoise"
MODEL = ROOT / "public" / "models" / "discogs-effnet-bsdynamic-1.onnx"
W_NAME, B_NAME = "0.model.classifier.1.weight", "0.model.classifier.1.bias"


def read_jsonl(path):
    return [json.loads(l) for l in path.read_text(encoding="utf-8").splitlines() if l.strip()]


def sigmoid(z):
    return 1 / (1 + np.exp(-z))


def load():
    labels = json.loads((ROOT / "public" / "models" / "labels.json").read_text(encoding="utf-8"))
    index = {f"{l['genre']}---{l['style']}": i for i, l in enumerate(labels)}
    mapping = json.loads((DATA / "discogs-map.json").read_text(encoding="utf-8"))
    styles_of, genres_of = {}, {}
    for g in read_jsonl(DATA / "catalog.jsonl"):
        for s in g["samples"]:
            genres_of.setdefault(s["url"], set()).add(g["genre"])
            if g["genre"] in mapping:
                styles_of.setdefault(s["url"], set()).update(index[k] for k in mapping[g["genre"]])
    X, P, mapped, urls = [], [], [], []
    for r in read_jsonl(DATA / "embeddings.jsonl"):
        if r["url"] not in genres_of:
            continue
        X.append(np.frombuffer(base64.b64decode(r["q"]), dtype=np.int8).astype(np.float32) * r["scale"])
        P.append(sorted(styles_of.get(r["url"], ())))
        mapped.append(r["url"] in styles_of)
        urls.append(r["url"])
    return labels, np.stack(X), P, np.array(mapped), urls


def hits(scores, P, k):
    top = np.argsort(-scores, axis=1)[:, :k]
    return float(np.mean([bool(set(t) & set(p)) for t, p in zip(top, P)]))


def train(X, P, W0, b0, keep, pos_weight, epochs, lr=1e-3):
    n = len(X)
    T = sigmoid(X @ W0.T + b0)                     # le modèle d'origine sert de professeur
    M = np.ones_like(T)                           # poids de chaque sortie dans la perte
    for i, p in enumerate(P):
        T[i, p] = 1.0
        M[i, p] = pos_weight
    W, b = W0.copy(), b0.copy()
    mW, vW, mb, vb = (np.zeros_like(W), np.zeros_like(W), np.zeros_like(b), np.zeros_like(b))
    for step in range(1, epochs + 1):                # lot complet : quelques milliers d'extraits
        y = sigmoid(X @ W.T + b)
        g = M * (y - T) / n                           # dérivée de l'entropie croisée binaire
        gW = g.T @ X + keep * (W - W0)
        gb = g.sum(0)
        for prm, grd, m, v in ((W, gW, mW, vW), (b, gb, mb, vb)):
            m *= 0.9; m += 0.1 * grd
            v *= 0.999; v += 0.001 * grd * grd
            prm -= lr * (m / (1 - 0.9 ** step)) / (np.sqrt(v / (1 - 0.999 ** step)) + 1e-8)
    return W, b


def evaluate(W, b, W0, b0, X, P, mapped, va):
    vm = va & mapped
    s, s0 = X[vm] @ W.T + b, X[vm] @ W0.T + b0
    Pv = [P[i] for i in np.where(vm)[0]]
    other = va & ~mapped                             # musique hors des genres reliés : ne doit pas bouger
    new, old = X[other] @ W.T + b, X[other] @ W0.T + b0
    a1, top3 = np.argmax(new, 1), np.argsort(-old, 1)[:, :3]
    same = np.mean(a1 == top3[:, 0])
    near = np.mean((top3 == a1[:, None]).any(1))
    return {
        "top1_avant": hits(s0, Pv, 1), "top5_avant": hits(s0, Pv, 5),
        "top1_apres": hits(s, Pv, 1), "top5_apres": hits(s, Pv, 5),
        "stabilite_hors_genres": float(same), "nouveau_1er_dans_top3": float(near), "val_relies": int(vm.sum()), "val_autres": int(other.sum()),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", type=float, default=0.01, help="pénalité d'écart aux poids d'origine")
    ap.add_argument("--pos-weight", type=float, default=1.0, help="poids du style Every Noise dans la perte")
    ap.add_argument("--anchor", type=int, default=10000, help="extraits d'autres genres gardés comme ancres")
    ap.add_argument("--epochs", type=int, default=300)
    ap.add_argument("--sweep", action="store_true", help="essaie plusieurs réglages et garde le meilleur")
    ap.add_argument("--min-stable", type=float, default=0.8,
                    help="part minimale des extraits hors genres reliés dont le 1er style ne change pas")
    a = ap.parse_args()

    model = onnx.load(MODEL)
    inits = {t.name: t for t in model.graph.initializer}
    W0 = numpy_helper.to_array(inits[W_NAME]).astype(np.float32)
    b0 = numpy_helper.to_array(inits[B_NAME]).astype(np.float32)
    labels, X, P, mapped, urls = load()
    va = np.array([int(hashlib.md5(u.encode()).hexdigest(), 16) % 1000 < 100 for u in urls])
    tr = ~va & mapped
    rng = np.random.default_rng(0)
    anchors = rng.permutation(np.where(~va & ~mapped)[0])[:a.anchor]
    tr[anchors] = True                               # P vide : cible = prédiction d'origine seule
    print(f"{mapped.sum()} extraits reliés à un style Discogs ({(tr & mapped).sum()} entraînement), "
          f"{len(anchors)} ancres, "
          f"{(~mapped).sum()} autres (contrôle de stabilité)")
    Ptr = [P[i] for i in np.where(tr)[0]]

    grid = [(k, w) for k in (0.01, 0.003, 0.001) for w in (1.0, 3.0, 10.0)] if a.sweep else [(a.keep, a.pos_weight)]
    best = None
    for keep, w in grid:
        W, b = train(X[tr], Ptr, W0, b0, keep, w, a.epochs)
        r = evaluate(W, b, W0, b0, X, P, mapped, va)
        print(f"keep={keep:<6} pos-weight={w:<4} top-1 {r['top1_avant']:.1%} → {r['top1_apres']:.1%} · "
              f"top-5 {r['top5_avant']:.1%} → {r['top5_apres']:.1%} · 1er inchangé {r['stabilite_hors_genres']:.1%}"
              f" (dans le top 3 d'origine : {r['nouveau_1er_dans_top3']:.1%})")
        # Meilleur top-5 parmi les réglages qui laissent le reste presque intact
        if r["stabilite_hors_genres"] >= a.min_stable and (best is None or r["top5_apres"] > best[2]["top5_apres"]):
            best = (W, b, r, keep, w)
    if best is None:
        raise SystemExit(f"Aucun réglage ne garde au moins {a.min_stable:.0%} de stabilité : rien n'est écrit.")
    W, b, r, keep, w = best
    out = DATA / "merged"
    out.mkdir(parents=True, exist_ok=True)
    inits[W_NAME].CopyFrom(numpy_helper.from_array(W.astype(np.float32), W_NAME))
    inits[B_NAME].CopyFrom(numpy_helper.from_array(b.astype(np.float32), B_NAME))
    onnx.save(model, out / "discogs-effnet-everynoise.onnx")
    (out / "report.json").write_text(json.dumps({**r, "keep": keep, "pos_weight": w}, indent=1), encoding="utf-8")
    print(f"retenu : keep={keep} pos-weight={w} → {out / 'discogs-effnet-everynoise.onnx'}")


if __name__ == "__main__":
    main()
