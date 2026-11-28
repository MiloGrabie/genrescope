"""Étape 3 : tête de classification « genres Every Noise » sur les empreintes Discogs-EffNet.

Entrées : data/everynoise/catalog.jsonl (genres de chaque extrait) et embeddings.jsonl (empreintes).
Un même extrait peut appartenir à plusieurs genres : la cible est alors partagée entre eux.
Modèle : couche linéaire + softmax (1280 → nombre de genres), entraînée avec Adam ; le corps
Discogs-EffNet reste tel quel, comme pour les corrections des utilisateurs.

Sortie : data/everynoise/head/
  everynoise-head.bin   poids int8, [genres × 1280], ligne par ligne
  everynoise-head.json  { labels, dim, scales, bias, metrics } ; logit = (octets · scale) · x + bias
La normalisation des empreintes est déjà intégrée aux poids : x est l'empreinte brute.

    python scripts/everynoise/train.py [--min-samples 8] [--epochs 40] [--val 0.1]
Dépendance : numpy.
"""
import argparse
import base64
import hashlib
import json
import pathlib

import numpy as np

DATA = pathlib.Path(__file__).resolve().parents[2] / "data" / "everynoise"


def read_jsonl(path):
    if not path.exists():
        return []
    return [json.loads(l) for l in path.read_text(encoding="utf-8").splitlines() if l.strip()]


def load(min_samples):
    genres_of = {}
    for g in read_jsonl(DATA / "catalog.jsonl"):
        for s in g["samples"]:
            genres_of.setdefault(s["url"], set()).add(g["genre"])
    rows = [r for r in read_jsonl(DATA / "embeddings.jsonl") if r["url"] in genres_of]
    if not rows:
        raise SystemExit("Aucune empreinte : lancez fetch.mjs puis embed.mjs.")
    count = {}
    for r in rows:
        for g in genres_of[r["url"]]:
            count[g] = count.get(g, 0) + 1
    labels = sorted(g for g, c in count.items() if c >= min_samples)
    if len(labels) < 2:
        raise SystemExit(f"Moins de 2 genres ont au moins {min_samples} extraits : baissez --min-samples.")
    index = {g: i for i, g in enumerate(labels)}
    X, Y, urls = [], [], []
    for r in rows:
        ys = [index[g] for g in genres_of[r["url"]] if g in index]
        if not ys:
            continue
        q = np.frombuffer(base64.b64decode(r["q"]), dtype=np.int8).astype(np.float32)
        X.append(q * r["scale"])
        Y.append(ys)
        urls.append(r["url"])
    return np.stack(X), Y, urls, labels


def topk_hits(logits, Y, k):
    top = np.argsort(-logits, axis=1)[:, :k]
    return float(np.mean([bool(set(t) & set(y)) for t, y in zip(top, Y)]))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--min-samples", type=int, default=8, help="extraits minimum pour garder un genre")
    ap.add_argument("--epochs", type=int, default=40)
    ap.add_argument("--batch", type=int, default=256)
    ap.add_argument("--lr", type=float, default=1e-3)
    ap.add_argument("--weight-decay", type=float, default=1e-4)
    ap.add_argument("--val", type=float, default=0.1, help="part des extraits gardée pour la validation")
    ap.add_argument("--seed", type=int, default=0)
    a = ap.parse_args()

    X, Y, urls, labels = load(a.min_samples)
    n, dim = X.shape
    C = len(labels)
    # Découpage stable : un extrait reste du même côté d'un lancement à l'autre.
    is_val = np.array([int(hashlib.md5(u.encode()).hexdigest(), 16) % 1000 < a.val * 1000 for u in urls])
    tr, va = np.where(~is_val)[0], np.where(is_val)[0]
    print(f"{n} extraits, {C} genres, {len(tr)} entraînement / {len(va)} validation")

    mean, std = X[tr].mean(0), X[tr].std(0) + 1e-6
    Z = (X - mean) / std
    T = np.zeros((n, C), dtype=np.float32)
    for i, ys in enumerate(Y):
        T[i, ys] = 1.0 / len(ys)

    rng = np.random.default_rng(a.seed)
    W = np.zeros((dim, C), dtype=np.float32)
    b = np.zeros(C, dtype=np.float32)
    mW, vW, mb, vb = np.zeros_like(W), np.zeros_like(W), np.zeros_like(b), np.zeros_like(b)
    step, best, best_state, patience = 0, -1.0, None, 0
    for epoch in range(1, a.epochs + 1):
        order = rng.permutation(tr)
        loss = 0.0
        for s in range(0, len(order), a.batch):
            idx = order[s:s + a.batch]
            z = Z[idx] @ W + b
            z -= z.max(1, keepdims=True)
            p = np.exp(z)
            p /= p.sum(1, keepdims=True)
            loss -= float((T[idx] * np.log(p + 1e-9)).sum())
            g = (p - T[idx]) / len(idx)
            gW = Z[idx].T @ g + a.weight_decay * W
            gb = g.sum(0)
            step += 1
            for prm, grd, m, v in ((W, gW, mW, vW), (b, gb, mb, vb)):
                m *= 0.9; m += 0.1 * grd
                v *= 0.999; v += 0.001 * grd * grd
                prm -= a.lr * (m / (1 - 0.9 ** step)) / (np.sqrt(v / (1 - 0.999 ** step)) + 1e-8)
        msg = f"époque {epoch:3d} · perte {loss / len(tr):.3f}"
        if len(va):
            lv = Z[va] @ W + b
            t1, t5 = topk_hits(lv, [Y[i] for i in va], 1), topk_hits(lv, [Y[i] for i in va], 5)
            msg += f" · validation top-1 {t1:.1%} top-5 {t5:.1%}"
            if t5 > best:
                best, best_state, patience = t5, (W.copy(), b.copy(), t1, t5), 0
            else:
                patience += 1
        print(msg)
        if len(va) and patience >= 5:
            print("plus de progrès en validation : arrêt")
            break
    if best_state:
        W, b, t1, t5 = best_state
        metrics = {"val_top1": t1, "val_top5": t5, "val_size": int(len(va))}
    else:
        metrics = {}

    # Normalisation intégrée : logit = W'·x + b', avec W' = W/std et b' = b - (mean/std)·W
    Wf = (W / std[:, None]).T                       # [C, dim]
    bf = b - (mean / std) @ W
    scales = np.abs(Wf).max(1) / 127 + 1e-12
    q = np.round(Wf / scales[:, None]).astype(np.int8)

    out = DATA / "head"
    out.mkdir(parents=True, exist_ok=True)
    (out / "everynoise-head.bin").write_bytes(q.tobytes())
    (out / "everynoise-head.json").write_text(json.dumps({
        "labels": labels, "dim": int(dim),
        "scales": [float(s) for s in scales], "bias": [float(x) for x in bf],
        "metrics": metrics, "samples": int(n),
    }, ensure_ascii=False), encoding="utf-8")
    # Contrôle : la tête quantifiée donne les mêmes résultats que la tête entraînée.
    if len(va):
        lq = X[va] @ (q.astype(np.float32) * scales[:, None]).T + bf
        print(f"tête int8 : top-5 {topk_hits(lq, [Y[i] for i in va], 5):.1%}")
    print(f"OK : {C} genres → {out}")


if __name__ == "__main__":
    main()
