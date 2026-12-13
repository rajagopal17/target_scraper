/**
 * One topics job: a weekly re-fit (cluster every active call, keep last week's ids and names where topics match,
 * name the new ones) or a daily assign (put newly found calls into the nearest topic). Runs only in the topics
 * container. It reads `projects` and writes only the topic_* tables, so nothing it does can change the calls,
 * a scraper run, or the API's other answers.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { DB } from '../db/db.js';
import type { Logger } from '../log/logger.js';
import { clusterTopics, matchTopics, nearestTopic, topicCentre } from './cluster.js';
import type { Embedder } from './embed.js';
import { ctfidf, pickKeywords } from './keywords.js';
import { keywordName, type TopicNamer } from './naming.js';
import { TopicStore, type ActiveCall } from './store.js';

export type TopicJobKind = 'refit' | 'assign';

export interface TopicJobDeps {
  db: DB;
  embedder: Embedder;
  namer: TopicNamer;
  logger: Logger;
  minTopicSize: number;
  seed?: number;
  /** Fixed number of topics (tests); default about √(n/2). */
  k?: number;
}

export interface TopicJobResult { runId: string; kind: TopicJobKind; calls: number; embedded: number; topics: number; assigned: number; notGrouped: number; named: number }

/** The text the clustering reads: title, sector and expertise (not location, so topics follow subject). */
export const callText = (c: Pick<ActiveCall, 'project_name' | 'sector' | 'expertise'>) =>
  [c.project_name, c.sector, c.expertise].filter((x) => x && x.trim()).join('. ');
const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32);

/** Only one topics job at a time, across processes. */
async function withLock<T>(db: DB, work: () => Promise<T>): Promise<T | null> {
  const c = await db.pool.connect();
  try {
    const got = (await c.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [`topics-job:${db.schema}`])).rows[0].ok;
    if (!got) return null;
    try { return await work(); } finally { await c.query('SELECT pg_advisory_unlock(hashtext($1))', [`topics-job:${db.schema}`]).catch(() => undefined); }
  } finally {
    c.release();
  }
}

/** Runs one job. Returns null when another topics job holds the lock. Throws only after recording the failure. */
export async function runTopicJob(d: TopicJobDeps, requested: TopicJobKind): Promise<TopicJobResult | null> {
  return withLock(d.db, async () => {
    const store = new TopicStore(d.db.pool);
    await store.failStaleRuns();
    // No topics yet: an assign has nothing to assign to, so it becomes the first re-fit.
    const kind: TopicJobKind = requested === 'assign' && !(await store.activeTopics()).length ? 'refit' : requested;
    const runId = `${new Date().toISOString().slice(0, 10)}-${kind}-${randomUUID().slice(0, 8)}`;
    await store.startRun(runId, kind);
    try {
      const result = kind === 'refit' ? await refit(d, store, runId) : await assign(d, store, runId);
      await store.finishRun(runId, 'done', { stats: result });
      d.logger.info(result, 'topics job done');
      return result;
    } catch (e) {
      await store.finishRun(runId, 'failed', { error: (e as Error).message.slice(0, 500) }).catch(() => undefined);
      d.logger.error({ runId, kind, err: (e as Error).message }, 'topics job failed; the last good topics stay');
      throw e;
    }
  });
}

/** Embeds calls whose text is new or changed; returns every active call's vector. */
async function vectorsFor(d: TopicJobDeps, store: TopicStore, calls: ActiveCall[]): Promise<{ vectors: Map<number, number[]>; embedded: number }> {
  const known = await store.embeddings(d.embedder.model);
  const todo = calls.filter((c) => known.get(c.id)?.hash !== hash(callText(c)));
  // Rounded to float4 now, as stored, so a re-fit on unchanged calls sees exactly the same numbers as the first fit.
  const fresh = (await d.embedder.embed(todo.map(callText))).map((v) => v.map((x) => Math.fround(x)));
  const rows = todo.map((c, i) => ({ id: c.id, hash: hash(callText(c)), vector: fresh[i] }));
  await store.saveEmbeddings(d.embedder.model, rows);
  const vectors = new Map<number, number[]>();
  for (const c of calls) vectors.set(c.id, rows.find((r) => r.id === c.id)?.vector ?? known.get(c.id)!.vector);
  return { vectors, embedded: rows.length };
}

async function refit(d: TopicJobDeps, store: TopicStore, runId: string): Promise<TopicJobResult> {
  const calls = await store.activeCalls();
  const { vectors, embedded } = await vectorsFor(d, store, calls);
  const list = calls.map((c) => vectors.get(c.id)!);
  const { labels, topics: count } = clusterTopics(list, { minTopicSize: d.minTopicSize, seed: d.seed, k: d.k });

  const groups = Array.from({ length: count }, (_, t) => calls.map((c, i) => ({ c, v: list[i], l: labels[i] })).filter((x) => x.l === t));
  const centres = groups.map((g) => topicCentre(g.map((x) => x.v)));
  const candidates = ctfidf(groups.map((g) => g.map((x) => callText(x.c))));
  const flat = [...new Set(candidates.flat())];
  const flatVectors = flat.length ? await d.embedder.embed(flat) : [];
  const vecOf = new Map(flat.map((t, i) => [t, flatVectors[i]]));

  const previous = await store.activeTopics();
  const matched = matchTopics(centres.map((c) => c.centre), previous);
  const now = new Date().toISOString();
  let named = 0;

  // Names first (outside the transaction: LLM calls are slow), then one transaction for every write.
  const planned = [];
  for (let t = 0; t < count; t++) {
    const keywords = pickKeywords(candidates[t], candidates[t].map((w) => vecOf.get(w)!), centres[t].centre);
    const old = previous.find((p) => p.id === matched.get(t));
    let name = old?.name;
    let namedBy = old?.named_by ?? 'keywords';
    if (!old || old.named_by === 'keywords') {
      const titles = [...groups[t]].sort((a, b) => cosSim(b.v, centres[t].centre) - cosSim(a.v, centres[t].centre)).map((x) => x.c.project_name);
      const ai = await d.namer.name(runId, keywords, titles);
      if (ai) { name = ai; namedBy = 'ai'; named++; } else if (!old) { name = keywordName(keywords); namedBy = 'keywords'; }
    }
    planned.push({ t, oldId: old?.id, name: name!, namedBy, keywords, ...centres[t] });
  }

  const client = await d.db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE topic_topics SET active = FALSE WHERE active');
    const idOf = new Map<number, number>();
    for (const p of planned) {
      if (p.oldId !== undefined) {
        await client.query(`UPDATE topic_topics SET name = $2, named_by = $3, keywords = $4, centre = $5, threshold = $6, active = TRUE, fitted_run = $7
          WHERE id = $1`, [p.oldId, p.name, p.namedBy, JSON.stringify(p.keywords), p.centre, p.threshold, runId]);
        idOf.set(p.t, p.oldId);
      } else {
        const r = await client.query<{ id: number }>(`INSERT INTO topic_topics(name, named_by, keywords, centre, threshold, active, fitted_run, created_at)
          VALUES ($1, $2, $3, $4, $5, TRUE, $6, $7) RETURNING id`, [p.name, p.namedBy, JSON.stringify(p.keywords), p.centre, p.threshold, runId, now]);
        idOf.set(p.t, r.rows[0].id);
      }
    }
    await client.query('DELETE FROM topic_members');
    for (let i = 0; i < calls.length; i++) {
      const l = labels[i];
      await client.query('INSERT INTO topic_members(project_id, topic_id, assigned_at, run_id) VALUES ($1, $2, $3, $4)',
        [calls[i].id, l === null ? null : idOf.get(l)!, now, runId]);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
  const notGrouped = labels.filter((l) => l === null).length;
  return { runId, kind: 'refit', calls: calls.length, embedded, topics: count, assigned: calls.length - notGrouped, notGrouped, named };
}

async function assign(d: TopicJobDeps, store: TopicStore, runId: string): Promise<TopicJobResult> {
  const calls = await store.activeCalls();
  const have = await store.memberIds();
  const todo = calls.filter((c) => !have.has(c.id));
  const topics = await store.activeTopics();
  const { vectors, embedded } = await vectorsFor(d, store, todo);
  const now = new Date().toISOString();
  let notGrouped = 0;
  for (const c of todo) {
    const id = nearestTopic(vectors.get(c.id)!, topics);
    if (id === null) notGrouped++;
    await d.db.pool.query(`INSERT INTO topic_members(project_id, topic_id, assigned_at, run_id) VALUES ($1, $2, $3, $4)
      ON CONFLICT (project_id) DO UPDATE SET topic_id = EXCLUDED.topic_id, assigned_at = EXCLUDED.assigned_at, run_id = EXCLUDED.run_id`,
    [c.id, id, now, runId]);
  }
  return { runId, kind: 'assign', calls: todo.length, embedded, topics: topics.length, assigned: todo.length - notGrouped, notGrouped, named: 0 };
}

function cosSim(a: number[], b: number[]): number { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; }
