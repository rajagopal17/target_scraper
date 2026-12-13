/**
 * Topic keywords: c-TF-IDF proposes candidates (words common in this topic and rare in the others), then the
 * candidates closest to the topic's centre in embedding space are kept, skipping near-duplicates. This is the
 * c-TF-IDF + "KeyBERTInspired" mix BERTopic recommends.
 */
import { cosine, type Vec } from './cluster.js';

const STOP = new Set(`a about above after again against all also am an and any are as at be been before being below between
both but by can could did do does doing down during each few for from further had has have having he her here hers him
his how i if in into is it its itself just me more most my no nor not now of off on once only or other our out over own
same she should so some such than that the their them then there these they this those through to too under until up
very was we were what when where which while who whom why will with you your
call calls proposal proposals request application applications grant grants funding fund funds award awards program
programs programme programmes project projects opportunity opportunities notice support supporting new fy year phase
cooperative agreement agreements initiative initiatives services service activities activity based related area areas
including within across national institute institutes nih trans us u s 2024 2025 2026 2027 2028 ii iii iv`.split(/\s+/).filter(Boolean));

/**
 * Lower-case words and two-word phrases, without stop words or numbers. Phrases never cross a field or clause
 * boundary (. , ; : | ( ) /), so a title ending "health research" and a sector starting "Research" do not make
 * "research research"; a phrase of one word twice is dropped.
 */
export function terms(text: string): string[] {
  const out: string[] = [];
  for (const part of text.toLowerCase().split(/[.,;:|()/]+/)) {
    const words = part.replace(/[^a-z\s-]/g, ' ').split(/[\s-]+/).filter((w) => w.length > 2 && !STOP.has(w));
    out.push(...words);
    for (let i = 0; i + 1 < words.length; i++) if (words[i] !== words[i + 1]) out.push(`${words[i]} ${words[i + 1]}`);
  }
  return out;
}

/**
 * c-TF-IDF over topics (each topic = all its calls' text joined). Weight of term t in topic c:
 * tf(t, c) / |c| × log(1 + A / f(t)), with A the average number of terms per topic and f(t) its count in all topics.
 */
export function ctfidf(topicTexts: string[][], perTopic = 30): string[][] {
  const counts = topicTexts.map((docs) => {
    const m = new Map<string, number>();
    for (const d of docs) for (const t of terms(d)) m.set(t, (m.get(t) ?? 0) + 1);
    return m;
  });
  const total = new Map<string, number>();
  for (const m of counts) for (const [t, n] of m) total.set(t, (total.get(t) ?? 0) + n);
  const sizes = counts.map((m) => [...m.values()].reduce((a, b) => a + b, 0) || 1);
  const avg = sizes.reduce((a, b) => a + b, 0) / (sizes.length || 1);
  return counts.map((m, i) => {
    const all = [...m];
    // A word that appears once in a topic says little about it, unless the topic is too small to repeat words.
    const repeated = all.filter(([, n]) => n >= 2);
    return (repeated.length >= 3 ? repeated : all)
      .map(([t, n]) => ({ t, w: (n / sizes[i]) * Math.log(1 + avg / total.get(t)!) }))
      .sort((a, b) => b.w - a.w || a.t.localeCompare(b.t))
      .slice(0, perTopic)
      .map((x) => x.t);
  });
}

/**
 * The `n` candidates closest to the topic centre, each at most `maxOverlap` similar to one already kept
 * (so "genome" and "genome research" do not both appear).
 */
export function pickKeywords(candidates: string[], vectors: Vec[], centre: Vec, n = 3, maxOverlap = 0.8): string[] {
  const ranked = candidates.map((t, i) => ({ t, v: vectors[i], sim: cosine(vectors[i], centre) })).sort((a, b) => b.sim - a.sim);
  const kept: typeof ranked = [];
  for (const c of ranked) {
    if (kept.length >= n) break;
    if (kept.some((k) => cosine(k.v, c.v) > maxOverlap || k.t.includes(c.t) || c.t.includes(k.t))) continue;
    kept.push(c);
  }
  return kept.map((k) => k.t);
}
