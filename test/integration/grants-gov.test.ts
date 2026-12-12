import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SiteInput } from '../../src/config/schema.js';
import { EXPORT_BUTTON, mapRow, parseCsv, pruneOldFiles, sameDayFile } from '../../src/feeds/grants-gov.js';
import { FIX, makeTestApp, runAndWait } from '../helpers/app.js';
import type { FakePage } from '../helpers/fake-session.js';

type SiteRun = { site_id: string; status: string; counts: Record<string, number>; error: string | null };

const URL = 'https://www.grants.gov/search-grants';
const SITE: SiteInput = { id: 'grants_gov', name: 'Grants.gov', kind: 'csv_feed', entryUrl: URL, auth: 'none', attachments: false, enabled: true };
const CSV = readFileSync(path.join(FIX, 'grants_gov/grants-search.csv'));
const PAGE = '<html><body><button>Export results as .csv</button></body></html>';
const pages = (csv: Buffer = CSV, html = PAGE): Record<string, FakePage> => ({ [URL]: { html, download: { filename: 'grants-search-202612010930.csv', data: csv } } });
const feedDir = (tmp: string) => path.join(tmp, 'data', 'grants_gov');
const siteRun = (run: Record<string, unknown>) => (run.site_runs as SiteRun[]).find((s) => s.site_id === 'grants_gov')!;

describe('grants.gov CSV parsing and mapping', () => {
  it('parses quoted fields with commas, "" escapes and newlines', async () => {
    const { header, rows } = parseCsv(CSV.toString('utf8'));
    expect(header).toContain('applicant_types');
    expect(rows).toHaveLength(6);
    expect(rows[0].summary_description.replace(/\r\n/g, '\n')).toBe('Multi-line summary, with "quotes"\nand a second line'); // fixture may be CRLF on Windows checkouts
  });

  it('maps a row to the agreed fields', async () => {
    const { rows } = parseCsv(CSV.toString('utf8'));
    expect(mapRow(rows[0])).toEqual({
      project_name: 'Community Health Worker Training Program', related_url: 'https://simpler.grants.gov/opportunity/a1',
      published_date: '2026-11-01', deadline: '2026-12-20', location: 'United States', sector: 'Health; Education',
      expertise: 'Community Health Training; Workforce Support', consultant_type: 'ngo', engagement_period_months: null,
    });
    expect(mapRow(rows[1]).deadline).toBe('2026-11-15');                 // forecasted_close_date fallback
    expect(mapRow(rows[1]).sector).toBe('Law, Justice and Legal Services');
  });

  it('same-day guard and 10-day retention go by the file stamp', async () => {
    const dir = path.join((await makeTestApp()).tmp, 'feed');
    mkdirSync(dir, { recursive: true });
    for (const f of ['grants-search-202611200800.csv', 'grants-search-202611210800.csv', 'grants-search-202612010700.csv', 'notes.txt']) writeFileSync(path.join(dir, f), 'x');
    expect(sameDayFile(dir, '2026-12-01')).toBe('grants-search-202612010700.csv');
    expect(sameDayFile(dir, '2026-12-02')).toBeNull();
    expect(pruneOldFiles(dir, '2026-12-01')).toEqual(['grants-search-202611200800.csv']);
    expect(readdirSync(dir).sort()).toEqual(['grants-search-202611210800.csv', 'grants-search-202612010700.csv', 'notes.txt']);
  });
});

describe('grants.gov feed run (csv_feed)', () => {
  it('imports NGO-eligible, non-expired, prefilter-clean rows without any LLM call, and keeps the file', async () => {
    const app = await makeTestApp({ pages: pages(), sites: [SITE] });
    const run = await runAndWait(app, { trigger: 'cli' });
    const sr = siteRun(run);
    expect(sr.status).toBe('ok');
    // a1 new, a2 expired (stale forecast), a3 ineligible, a4 prefilter, a5 no dates → kept, a6 new
    expect(sr.counts).toMatchObject({ seen: 6, new: 3, excluded: 2, expired: 1, review: 0 });
    expect(app.transport.calls).toHaveLength(0);
    const names = (await app.repo.queryProjects({ site: 'grants_gov', status: 'all' })).items.map((p) => p.project_name).sort();
    expect(names).toEqual(['Arts Education Partnerships', 'Community Health Worker Training Program', 'Food Security Research Forecast']);
    expect(readdirSync(feedDir(app.tmp))).toEqual([expect.stringMatching(/^grants-search-20261201\d{4}\.csv$/)]);
    expect(app.fetcher.sessions[0].log.map((l) => l.op)).toEqual(['goto', 'clickDownload']);
  });

  it('a second run on the same day stops before opening the browser', async () => {
    const app = await makeTestApp({ pages: pages(), sites: [SITE] });
    await runAndWait(app, { trigger: 'cli' });
    const run = await runAndWait(app, { trigger: 'cli' });
    const sr = siteRun(run);
    expect(sr.status).toBe('skipped');
    expect(sr.error).toMatch(/grants\.gov CSV for 2026-12-01 already exists \(grants-search-20261201\d{4}\.csv\); skipping/);
    expect(app.fetcher.sessions).toHaveLength(1);
  });

  it('dedups across days: a rerun with the same rows updates nothing', async () => {
    const app = await makeTestApp({ pages: pages(), sites: [SITE] });
    await runAndWait(app, { trigger: 'cli' });
    // pretend the first file was yesterday's so the same-day guard lets the second run through
    for (const f of readdirSync(feedDir(app.tmp))) renameSync(path.join(feedDir(app.tmp), f), path.join(feedDir(app.tmp), f.replace('20261201', '20261130')));
    const sr = siteRun(await runAndWait(app, { trigger: 'cli' }));
    expect(sr.counts).toMatchObject({ new: 0, unchanged: 3 });
    expect((await app.repo.queryProjects({ site: 'grants_gov', status: 'all' })).items).toHaveLength(3);
  });

  it('dry run writes neither projects nor the file', async () => {
    const app = await makeTestApp({ pages: pages(), sites: [SITE] });
    const sr = siteRun(await runAndWait(app, { trigger: 'cli', dryRun: true }));
    expect(sr.counts).toMatchObject({ new: 3 });
    expect((await app.repo.queryProjects({ site: 'grants_gov', status: 'all' })).items).toHaveLength(0);
    expect(existsSync(feedDir(app.tmp))).toBe(false);
  });

  it('missing export button → drift_stopped with an attention item', async () => {
    const app = await makeTestApp({ pages: pages(CSV, '<html><body>redesigned</body></html>'), sites: [SITE] });
    const sr = siteRun(await runAndWait(app, { trigger: 'cli' }));
    expect(sr.status).toBe('drift_stopped');
    expect((await app.repo.listAttention()).map((a) => a.message).join()).toMatch(/export button missing or changed/);
  });

  it('missing mapped column → drift_stopped and nothing written', async () => {
    const broken = Buffer.from(CSV.toString('utf8').replace('applicant_types', 'eligible_applicants'));
    const app = await makeTestApp({ pages: pages(broken), sites: [SITE] });
    const sr = siteRun(await runAndWait(app, { trigger: 'cli' }));
    expect(sr.status).toBe('drift_stopped');
    expect(sr.error).toMatch(/missing column\(s\): applicant_types/);
    expect((await app.repo.queryProjects({ site: 'grants_gov', status: 'all' })).items).toHaveLength(0);
    expect(existsSync(feedDir(app.tmp))).toBe(false);
  });

  it('empty CSV → error with a feed_error attention item', async () => {
    const headerOnly = Buffer.from(CSV.toString('utf8').split('\n')[0] + '\n');
    const app = await makeTestApp({ pages: pages(headerOnly), sites: [SITE] });
    const sr = siteRun(await runAndWait(app, { trigger: 'cli' }));
    expect(sr.status).toBe('error');
    expect((await app.repo.listAttention()).find((a) => a.kind === 'feed_error')?.message).toMatch(/0 data rows/);
  });

  it('uses the selector the real page has', async () => {
    expect(EXPORT_BUTTON).toBe('text=Export results as .csv');
  });
});
