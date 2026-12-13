/**
 * Topic clustering, BERTopic's method rebuilt in Node: embeddings (done elsewhere) → UMAP to a few dimensions →
 * clusters → outliers left as "not grouped". k-means with k-means++ seeding stands in for HDBSCAN; a distance
 * cut-off and a minimum topic size give the "not grouped" bucket HDBSCAN would. Everything is seeded, so the same
 * input gives the same topics.
 */
import { UMAP } from 'umap-js';

export type Vec = number[];

/** Small seeded PRNG (mulberry32): same seed, same topics. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const dot = (a: Vec, b: Vec) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
export const norm = (a: Vec) => Math.sqrt(dot(a, a));
export function normalize(a: Vec): Vec { const n = norm(a) || 1; return a.map((x) => x / n); }
export const cosine = (a: Vec, b: Vec) => dot(a, b) / ((norm(a) * norm(b)) || 1);
function dist2(a: Vec, b: Vec): number { let s = 0; for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; s += d * d; } return s; }

export function mean(vs: Vec[]): Vec {
  const out = new Array<number>(vs[0].length).fill(0);
  for (const v of vs) for (let i = 0; i < v.length; i++) out[i] += v[i];
  return out.map((x) => x / vs.length);
}

/** UMAP down to `dims` dimensions; small inputs are used as they are (UMAP needs more points than neighbours). */
export function reduce(vectors: Vec[], seed: number, dims = 5): Vec[] {
  if (vectors.length < 30) return vectors;
  const umap = new UMAP({ nComponents: dims, nNeighbors: Math.min(15, vectors.length - 1), minDist: 0, random: seededRandom(seed) });
  return umap.fit(vectors);
}

/** k-means with k-means++ seeding; the best of `restarts` runs by total squared distance. */
export function kmeans(points: Vec[], k: number, rand: () => number, restarts = 5, iterations = 100): number[] {
  let best: { labels: number[]; inertia: number } | null = null;
  for (let r = 0; r < restarts; r++) {
    const centres: Vec[] = [points[Math.floor(rand() * points.length)]];
    while (centres.length < k) {
      const d = points.map((p) => Math.min(...centres.map((c) => dist2(p, c))));
      const total = d.reduce((a, b) => a + b, 0);
      if (total === 0) break;
      let pick = rand() * total;
      let i = 0;
      while (pick > d[i] && i < d.length - 1) pick -= d[i++];
      centres.push(points[i]);
    }
    const labels = new Array<number>(points.length).fill(0);
    for (let it = 0; it < iterations; it++) {
      let moved = false;
      for (let i = 0; i < points.length; i++) {
        let bi = 0;
        let bd = Infinity;
        for (let c = 0; c < centres.length; c++) { const dd = dist2(points[i], centres[c]); if (dd < bd) { bd = dd; bi = c; } }
        if (labels[i] !== bi) { labels[i] = bi; moved = true; }
      }
      for (let c = 0; c < centres.length; c++) {
        const members = points.filter((_, i) => labels[i] === c);
        if (members.length) centres[c] = mean(members);
      }
      if (!moved && it > 0) break;
    }
    const inertia = points.reduce((s, p, i) => s + dist2(p, centres[labels[i]]), 0);
    if (!best || inertia < best.inertia) best = { labels, inertia };
  }
  return best!.labels;
}

/** About √(n/2) topics: 20 for 800 calls, never fewer than 2 or more than 40. */
export const topicCount = (n: number) => Math.max(2, Math.min(40, Math.round(Math.sqrt(n / 2))));

export interface Clustering {
  /** Topic index per input vector, or null for "not grouped". Indexes run 0..topics-1. */
  labels: (number | null)[];
  topics: number;
}

/**
 * Groups embeddings into topics. A point far from its cluster's centre (beyond mean + 2 sd of that cluster's
 * distances) is not grouped; so are clusters smaller than `minTopicSize`.
 */
export function clusterTopics(vectors: Vec[], o: { minTopicSize: number; seed?: number; k?: number }): Clustering {
  const n = vectors.length;
  if (n < o.minTopicSize) return { labels: vectors.map(() => null), topics: 0 };
  const seed = o.seed ?? 42;
  const points = reduce(vectors, seed);
  const raw = kmeans(points, Math.min(o.k ?? topicCount(n), n), seededRandom(seed + 1));
  const labels: (number | null)[] = [...raw];
  const ids = [...new Set(raw)];
  for (const c of ids) {
    const idx = raw.map((l, i) => (l === c ? i : -1)).filter((i) => i >= 0);
    const centre = mean(idx.map((i) => points[i]));
    const d = idx.map((i) => Math.sqrt(dist2(points[i], centre)));
    const m = d.reduce((a, b) => a + b, 0) / d.length;
    const sd = Math.sqrt(d.reduce((a, b) => a + (b - m) ** 2, 0) / d.length);
    idx.forEach((i, j) => { if (d[j] > m + 2 * sd) labels[i] = null; });
  }
  // Drop small clusters, then renumber 0..topics-1 by size (largest first) so output is stable.
  const sizes = new Map<number, number>();
  for (const l of labels) if (l !== null) sizes.set(l, (sizes.get(l) ?? 0) + 1);
  const kept = [...sizes].filter(([, s]) => s >= o.minTopicSize).sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([l]) => l);
  const renum = new Map(kept.map((l, i) => [l, i]));
  return { labels: labels.map((l) => (l === null ? null : renum.get(l) ?? null)), topics: kept.length };
}

/** A topic's centre in embedding space, and the cosine below which a new call is "not grouped". */
export function topicCentre(members: Vec[]): { centre: Vec; threshold: number } {
  const centre = normalize(mean(members));
  const sims = members.map((v) => cosine(v, centre)).sort((a, b) => a - b);
  const p5 = sims[Math.floor(sims.length * 0.05)] ?? 0;
  return { centre, threshold: Math.max(0.3, Math.min(0.9, p5)) };
}

/** The nearest topic for a new call, or null when it is below every topic's threshold. */
export function nearestTopic(v: Vec, topics: { id: number; centre: Vec; threshold: number }[]): number | null {
  let best: { id: number; sim: number } | null = null;
  for (const t of topics) {
    const sim = cosine(v, t.centre);
    if (sim >= t.threshold && (!best || sim > best.sim)) best = { id: t.id, sim };
  }
  return best?.id ?? null;
}

/**
 * Pairs this week's topics with last week's by centre similarity (greedy, best pairs first), so a topic that is
 * still there keeps its id and name. Returns new index → old id.
 */
export function matchTopics(next: Vec[], prev: { id: number; centre: Vec }[], minSimilarity = 0.85): Map<number, number> {
  const pairs: { i: number; id: number; sim: number }[] = [];
  next.forEach((c, i) => prev.forEach((p) => { const sim = cosine(c, p.centre); if (sim >= minSimilarity) pairs.push({ i, id: p.id, sim }); }));
  pairs.sort((a, b) => b.sim - a.sim);
  const out = new Map<number, number>();
  const used = new Set<number>();
  for (const p of pairs) {
    if (out.has(p.i) || used.has(p.id)) continue;
    out.set(p.i, p.id);
    used.add(p.id);
  }
  return out;
}
