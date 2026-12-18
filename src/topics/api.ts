/**
 * GET /api/v1/topics and GET /api/v1/topics/:id/projects (read scope). These only read the topic_* tables
 * (and join projects for counts). They import nothing heavy (no transformers.js, no UMAP), never throw: off,
 * missing tables, or any error answer 200 with no topics, so a topics problem can never reach another endpoint.
 * GET /projects is untouched.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { App } from '../app.js';

export interface TopicsResponse {
  fittedAt: string | null;
  assignedAt: string | null;
  topics: { id: number; name: string; namedBy: 'ai' | 'keywords'; keywords: string[]; size: number; newThisWeek: number }[];
  notGrouped: { size: number; newThisWeek: number };
}

const EMPTY: TopicsResponse = { fittedAt: null, assignedAt: null, topics: [], notGrouped: { size: 0, newThisWeek: 0 } };
const WEEK_MS = 7 * 24 * 3_600_000;

export const topicsEnabled = (app: Pick<App, 'config'>) => app.config.topics.enabled && process.env.TOPICS_ENABLED !== 'false';

const Page = z.object({
  limit: z.coerce.number().int().positive().max(200).default(10),
  offset: z.coerce.number().int().nonnegative().default(0),
});

async function tablesReady(app: App): Promise<boolean> {
  const r = await app.db.pool.query<{ ok: boolean }>(`SELECT to_regclass('topic_topics') IS NOT NULL AND to_regclass('topic_members') IS NOT NULL
    AND to_regclass('topic_runs') IS NOT NULL AS ok`);
  return r.rows[0]?.ok === true;
}

export async function readTopics(app: App, now = Date.now()): Promise<TopicsResponse> {
  if (!topicsEnabled(app) || !(await tablesReady(app))) return EMPTY;
  const q = app.db.pool;
  const since = new Date(now - WEEK_MS).toISOString();
  const runs = (await q.query<{ fitted: string | null; assigned: string | null }>(`SELECT
    MAX(finished_at) FILTER (WHERE kind = 'refit' AND status = 'done') AS fitted,
    MAX(finished_at) FILTER (WHERE status = 'done') AS assigned FROM topic_runs`)).rows[0];
  const topics = (await q.query<{ id: number; name: string; named_by: 'ai' | 'keywords'; keywords: string; size: number; fresh: number }>(`
    SELECT t.id, t.name, t.named_by, t.keywords, COUNT(p.id) AS size, COUNT(p.id) FILTER (WHERE p.scraped_at >= $1) AS fresh
    FROM topic_topics t
    JOIN topic_members m ON m.topic_id = t.id
    JOIN projects p ON p.id = m.project_id AND p.status = 'active'
    WHERE t.active
    GROUP BY t.id, t.name, t.named_by, t.keywords
    ORDER BY fresh DESC, size DESC, t.id
    LIMIT $2`, [since, app.config.topics.topN])).rows;
  const ng = (await q.query<{ size: number; fresh: number }>(`
    SELECT COUNT(p.id) AS size, COUNT(p.id) FILTER (WHERE p.scraped_at >= $1) AS fresh
    FROM projects p
    LEFT JOIN topic_members m ON m.project_id = p.id
    LEFT JOIN topic_topics t ON t.id = m.topic_id AND t.active
    WHERE p.status = 'active' AND t.id IS NULL`, [since])).rows[0];
  return {
    fittedAt: runs?.fitted ?? null,
    assignedAt: runs?.assigned ?? null,
    topics: topics.map((t) => ({ id: t.id, name: t.name, namedBy: t.named_by, keywords: JSON.parse(t.keywords) as string[], size: t.size, newThisWeek: t.fresh })),
    notGrouped: { size: ng?.size ?? 0, newThisWeek: ng?.fresh ?? 0 },
  };
}

export async function readTopicProjects(app: App, id: number, limit: number, offset: number) {
  const none = { items: [] as { id: number; firstSeen: string }[], total: 0 };
  if (!topicsEnabled(app) || !(await tablesReady(app))) return none;
  const q = app.db.pool;
  const where = `FROM topic_members m JOIN topic_topics t ON t.id = m.topic_id AND t.active
    JOIN projects p ON p.id = m.project_id AND p.status = 'active' WHERE m.topic_id = $1`;
  const total = (await q.query<{ n: number }>(`SELECT COUNT(*) AS n ${where}`, [id])).rows[0]?.n ?? 0;
  const items = (await q.query<{ id: number; first_seen: string }>(
    `SELECT p.id, p.scraped_at AS first_seen ${where} ORDER BY p.scraped_at DESC, p.id DESC LIMIT $2 OFFSET $3`, [id, limit, offset])).rows;
  return { items: items.map((r) => ({ id: r.id, firstSeen: r.first_seen })), total };
}

export function registerTopicRoutes(f: FastifyInstance, app: App): void {
  f.get('/api/v1/topics', async () => {
    try {
      return await readTopics(app);
    } catch (e) {
      app.logger.warn({ err: (e as Error).message }, 'GET /topics failed; answering with no topics');
      return EMPTY;
    }
  });
  f.get<{ Params: { id: string } }>('/api/v1/topics/:id/projects', async (req) => {
    const id = Number(req.params.id);
    const page = Page.safeParse(req.query ?? {});
    if (!Number.isInteger(id) || id < 1 || !page.success) return { items: [], total: 0 };
    try {
      return await readTopicProjects(app, id, page.data.limit, page.data.offset);
    } catch (e) {
      app.logger.warn({ err: (e as Error).message }, 'GET /topics/:id/projects failed; answering with none');
      return { items: [], total: 0 };
    }
  });
}
