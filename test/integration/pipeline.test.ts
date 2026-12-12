import { describe, expect, it } from 'vitest';
import { BudgetGuard, RunBudget } from '../../src/core/budget.js';
import { processCandidates } from '../../src/extract/pipeline.js';
import { loadContext } from '../../src/config/context.js';
import { silentLogger } from '../../src/log/logger.js';
import { executeSkill } from '../../src/skills/executor.js';
import { parseSkillYaml } from '../../src/skills/schema.js';
import type { Candidate } from '../../src/skills/types.js';
import { ADB_SITE, adbPages, fixture, makeTestApp, runAndWait, TODAY, testConfig } from '../helpers/app.js';
import { FakeSiteSession } from '../helpers/fake-session.js';

const cand = (i: number, text = `Consulting assignment number ${i}`): Candidate => ({
  url: `https://x.org/item/${i}`, fields: { project_name: `Consulting assignment ${i}`, related_url: `https://x.org/item/${i}` },
  listingText: text, itemHash: `h${i}`,
});

function pipe(app: Awaited<ReturnType<typeof makeTestApp>>, candidates: Candidate[], extra: Partial<Parameters<typeof processCandidates>[1]> = {}) {
  return processCandidates(
    { repo: app.repo, llm: app.llm, config: app.config, context: loadContext('extractor_context.md'), logger: silentLogger() },
    { candidates, site: { ...ADB_SITE, status: 'ready', createdAt: '', updatedAt: '', auth: 'none', attachments: false, enabled: true }, runId: 'run-x', dryRun: false, today: TODAY, ...extra },
  );
}

describe('extraction pipeline (F11)', () => {
  it('a batch of 12 items splits into 2 LLM calls', async () => {
    const app = await makeTestApp();
    const r = await pipe(app, Array.from({ length: 12 }, (_, i) => cand(i)));
    expect(app.transport.calls.filter((c) => c.schemaName === 'batch_extract')).toHaveLength(2);
    expect(r.counts.new).toBe(12);
  });

  it('a prefilter-excluded item makes no LLM call', async () => {
    const app = await makeTestApp();
    const r = await pipe(app, [cand(1, 'Construction of school buildings')]);
    expect(app.transport.calls).toHaveLength(0);
    expect(r.counts.excluded).toBe(1);
    const log = (await app.repo.query(`SELECT decisions FROM extraction_log WHERE model='prefilter'`))[0] as { decisions: string };
    expect(JSON.parse(log.decisions)[0]).toMatchObject({ include: false, reason: 'prefilter:construction of' });
  });

  it('a past deadline is never inserted; a missing deadline is kept', async () => {
    const app = await makeTestApp();
    const past = { ...cand(1), fields: { ...cand(1).fields, deadline: '2026-11-01' } };
    const none = cand(2);
    const r = await pipe(app, [past, none]);
    expect(r.counts).toMatchObject({ expired: 1, new: 1 });
    expect((await app.repo.queryProjects({ status: 'all' })).items.map((p) => p.related_url)).toEqual(['https://x.org/item/2']);
  });

  it('low confidence → review queue', async () => {
    const app = await makeTestApp();
    const r = await pipe(app, [cand(1, 'low confidence item text')]);
    expect(r.counts.review).toBe(1);
    expect((await app.repo.listReview())[0].reason).toBe('low_confidence');
  });

  it('missing mandatory field → review (missing_mandatory)', async () => {
    const app = await makeTestApp();
    const c = { ...cand(1), fields: { project_name: 'abc', related_url: null } };
    const r = await pipe(app, [c as Candidate]);
    expect(r.counts.review).toBe(1);
    expect((await app.repo.listReview())[0].reason).toBe('missing_mandatory');
  });

  it('schema-invalid LLM output → one repair → review', async () => {
    const app = await makeTestApp({ respond: () => '{"items": "broken"' });
    const r = await pipe(app, [cand(1), cand(2)]);
    expect(app.transport.calls).toHaveLength(2); // original + repair
    expect(r.counts.review).toBe(2);
    expect((await app.repo.listReview()).map((x) => x.reason)).toEqual(['schema_invalid', 'schema_invalid']);
  });

  it('budget exceeded mid-site keeps what was already saved', async () => {
    const app = await makeTestApp();
    const cfg = testConfig();
    // enough tokens for exactly one batch call
    const g = new BudgetGuard({ ...cfg.budgets.perSiteDefault, llmCalls: 1 }, new RunBudget(1e9, 3600));
    const r = await pipe(app, Array.from({ length: 15 }, (_, i) => cand(i)), { budget: g });
    g.dispose();
    expect(r.budgetError?.kind).toBe('llmCall');
    expect(r.counts.new).toBe(10);
    expect((await app.repo.queryProjects()).total).toBe(10);
  });

  it('dry-run writes nothing to projects', async () => {
    const app = await makeTestApp();
    const r = await pipe(app, [cand(1)], { dryRun: true });
    expect(r.rows).toHaveLength(1);
    expect((await app.repo.queryProjects({ status: 'all' })).total).toBe(0);
  });
});

describe('skill executor (F10) on synthetic ADB fixtures', () => {
  const skill = parseSkillYaml(fixture('adb_cms/skill.yaml'));
  const site = { ...ADB_SITE, status: 'ready' as const, createdAt: '', updatedAt: '', auth: 'none' as const, attachments: false, enabled: true };

  it('is deterministic: walks pagination and parses deterministic fields', async () => {
    const app = await makeTestApp();
    const s = new FakeSiteSession('adb_cms', adbPages());
    const r = await executeSkill(skill, s, { site, repo: app.repo, runId: 'r', today: TODAY, logger: silentLogger() });
    expect(r.pagesVisited).toBe(2);
    expect(r.driftSignals).toEqual([]);
    expect(r.candidates).toHaveLength(7);
    const first = r.candidates[0];
    expect(first.url).toBe('https://cms.adb.org/notice/12345');
    expect(first.fields).toMatchObject({ project_name: 'Gender Equality Assessment Consultant', deadline: '2027-01-15', location: 'INDIA' });
    expect(first.detail?.markdown).toMatch(/Expertise: gender analysis/);
    // expired item's detail page is never opened
    expect(s.log.some((l) => l.url === 'https://cms.adb.org/notice/12347')).toBe(false);
  });

  it('early stop: a fully known page stops after 1 page', async () => {
    const app = await makeTestApp({ pages: adbPages() });
    await app.approveSkillFile('adb_cms', 'adb_cms/skill.yaml');
    await runAndWait(app, { trigger: 'cli', siteIds: ['adb_cms'] });
    const s = new FakeSiteSession('adb_cms', adbPages());
    const r = await executeSkill(skill, s, { site, repo: app.repo, runId: 'r2', today: TODAY, logger: silentLogger() });
    expect(r.pagesVisited).toBe(1);
    expect(r.stopReason).toBe('known_page');
  });

  it('scroll pagination: re-reads the growing list until a scroll adds nothing new', async () => {
    const app = await makeTestApp();
    const rows = (n: number) => Array.from({ length: n }, (_, i) =>
      `<tr><td>${i}</td><td><a href="/notice/${900 + i}">Scroll consulting item ${i}</a></td><td>India</td><td>firm</td><td>15 Jan 2027</td></tr>`).join('');
    const page = (n: number) => `<html><body><h1>Consulting</h1><table class="results"><tbody>${rows(n)}</tbody></table></body></html>`;
    const base = 'https://cms.adb.org/consulting?page=1';
    const pages = {
      [base]: { html: page(2), afterScroll: `${base}&s=1` },
      [`${base}&s=1`]: { html: page(4), afterScroll: `${base}&s=2` },
      [`${base}&s=2`]: { html: page(4) },                                   // nothing new → stop
    };
    const scrollSkill = { ...skill, listing: { ...skill.listing, sort: 'unknown' as const, pagination: { type: 'scroll' as const, max_pages: 10 } }, detail: { ...skill.detail, open: 'never' as const } };
    const s = new FakeSiteSession('adb_cms', pages);
    const r = await executeSkill(scrollSkill, s, { site, repo: app.repo, runId: 'r', today: TODAY, logger: silentLogger() });
    expect(r.candidates.map((c) => c.fields.project_name)).toEqual([0, 1, 2, 3].map((i) => `Scroll consulting item ${i}`));
    expect(s.log.filter((l) => l.op === 'scroll')).toHaveLength(2);
    expect(r.pagesVisited).toBe(3);
  });

  it('a broken selector produces a drift signal, not a crash', async () => {
    const app = await makeTestApp();
    const pages = adbPages();
    pages['https://cms.adb.org/consulting?page=1'] = (pages['https://cms.adb.org/consulting?page=1'] as string).replace(/table class="results"/, 'table class="results-v2"');
    const s = new FakeSiteSession('adb_cms', pages);
    const r = await executeSkill(skill, s, { site, repo: app.repo, runId: 'r', today: TODAY, logger: silentLogger() });
    expect(r.driftSignals.length).toBeGreaterThan(0);
    expect(r.candidates).toEqual([]);
  });
});
