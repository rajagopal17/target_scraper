import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXPECTED_COLUMNS } from '../../src/config/context.js';
import { adbPages, fixture, makeTestApp, runAndWait, UNW_SITE } from '../helpers/app.js';
import { makePdf } from '../helpers/pdf.js';

async function unwPages() {
  return {
    'https://www.unwomen.org/en/about-us/programme-implementation#current': fixture('unwomen_pi/listing.html'),
    'https://www.unwomen.org/en/about-us/programme-implementation/cfp-india-wee': fixture('unwomen_pi/cfp-india-wee.html'),
    'https://www.unwomen.org/sites/default/files/2026-12/cfp-kenya-gbv.pdf': {
      binary: await makePdf([
        'Call for Proposal: Ending gender-based violence programme implementation in Kenya.',
        'UN Women Kenya Country Office seeks responsible parties (civil society organizations) to implement',
        'community mobilisation, survivor support services and policy advocacy on gender-based violence.',
        'Duration: 12 months. Eligible applicants: registered women-led NGOs and CSOs.',
        'Submission deadline as stated on the website. Budget ceiling USD 150,000.',
      ]),
    },
    'https://www.unwomen.org/sites/default/files/2026-11/tor-india-wee.pdf': {
      binary: await makePdf([
        'Terms of Reference: Women economic empowerment programme, Maharashtra and Odisha, India.',
        'The responsible party will deliver skills training, market linkages and gender-responsive budgeting.',
        'Duration: 12 months. Applicants must be registered civil society organizations in India.',
        'Proposals must be submitted no later than 15 January 2027, 17:00 India time, by email.',
      ]),
    },
  };
}

describe('Phase 1 offline fixture runs (F18 layer 2: zero network, zero tokens)', () => {
  it('ADB: full run stores consulting items, drops capital works and past deadlines; second run is ~free', async () => {
    const app = await makeTestApp({ pages: adbPages() });
    await app.approveSkillFile('adb_cms', 'adb_cms/skill.yaml');
    const run1 = await runAndWait(app, { trigger: 'cli', siteIds: ['adb_cms'] });
    expect(run1.status).toBe('completed');
    const sr1 = (run1.site_runs as { status: string; counts: Record<string, number>; tokens: number }[])[0];
    expect(sr1.status).toBe('ok');
    expect(sr1.counts).toMatchObject({ seen: 7, new: 4, excluded: 2, expired: 1, review: 0 });

    const rows = (await app.repo.queryProjects()).items;
    const byName = Object.fromEntries(rows.map((r) => [r.project_name, r]));
    expect(Object.keys(byName).sort()).toEqual([
      'Education Sector Monitoring and Evaluation Expert', 'Gender Equality Assessment Consultant',
      'Health Systems Strengthening Firm', 'Urban Water Policy Study',
    ]);
    expect(byName['Gender Equality Assessment Consultant']).toMatchObject({
      location: 'India', sector: 'Gender', consultant_type: 'individual', engagement_period_months: 6,
      deadline: '2027-01-15', related_url: 'https://cms.adb.org/notice/12345', published_date: '2026-11-01',
    });
    expect(byName['Education Sector Monitoring and Evaluation Expert']).toMatchObject({ deadline: null, engagement_period_months: 1.5 });

    // CSV export: exactly the 12 columns
    let csv = '';
    for await (const c of await app.repo.exportCsv()) csv += c;
    expect(csv.split('\n')[0]).toBe(EXPECTED_COLUMNS.join(','));
    expect(csv.trim().split('\n')).toHaveLength(5);

    const callsAfterRun1 = app.transport.calls.length;
    const run2 = await runAndWait(app, { trigger: 'cli', siteIds: ['adb_cms'] });
    const sr2 = (run2.site_runs as { counts: Record<string, number>; tokens: number }[])[0];
    expect(app.transport.calls.length).toBe(callsAfterRun1); // 0 LLM calls on the unchanged re-run
    expect(sr2.counts.new + sr2.counts.updated).toBe(0);
    expect(sr2.tokens).toBeLessThanOrEqual(sr1.tokens * 0.1); // DoD: ≤10% of first run's tokens
  });

  it('UN Women: PDF enrichment fills only null fields (incl. deadline for this site); old call is dropped', async () => {
    const app = await makeTestApp({ pages: await unwPages(), sites: [UNW_SITE] });
    await app.approveSkillFile('unwomen_pi', 'unwomen_pi/skill.yaml');
    const run = await runAndWait(app, { trigger: 'cli', siteIds: ['unwomen_pi'] });
    const sr = (run.site_runs as { status: string; counts: Record<string, number> }[])[0];
    expect(sr.status).toBe('ok');
    expect(sr.counts).toMatchObject({ seen: 3, new: 2, expired: 1 });
    const rows = Object.fromEntries((await app.repo.queryProjects()).items.map((r) => [r.related_url, r]));
    const kenya = rows['https://www.unwomen.org/sites/default/files/2026-12/cfp-kenya-gbv.pdf'];
    expect(kenya).toMatchObject({ deadline: '2026-12-30', consultant_type: 'ngo', engagement_period_months: 12 });
    const india = rows['https://www.unwomen.org/en/about-us/programme-implementation/cfp-india-wee'];
    expect(india).toMatchObject({ deadline: '2027-01-15', consultant_type: 'ngo', location: 'India' });
    // the listing deadline is authoritative: the PDF call must not overwrite it
    expect(app.transport.calls.filter((c) => c.schemaName === 'pdf_enrich')).toHaveLength(2);
  });

  it('a scanned PDF (no text) is skipped without an LLM call and nothing is written to disk', async () => {
    const pages: Record<string, unknown> = await unwPages();
    pages['https://www.unwomen.org/sites/default/files/2026-12/cfp-kenya-gbv.pdf'] = { binary: await makePdf([]) };
    pages['https://www.unwomen.org/sites/default/files/2026-11/tor-india-wee.pdf'] = { binary: await makePdf([]) };
    const app = await makeTestApp({ pages: pages as never, sites: [UNW_SITE] });
    await app.approveSkillFile('unwomen_pi', 'unwomen_pi/skill.yaml');
    const before = readdirSync(app.tmp, { recursive: true }).length;
    await runAndWait(app, { trigger: 'cli', siteIds: ['unwomen_pi'] });
    expect(app.transport.calls.filter((c) => c.schemaName === 'pdf_enrich')).toHaveLength(0);
    expect(readdirSync(app.tmp, { recursive: true }).length).toBe(before);
  });

  it('no credential, cookie or API key appears in logs, skill files, fixtures or the DB (grep)', async () => {
    const app = await makeTestApp({ pages: adbPages() });
    await app.approveSkillFile('adb_cms', 'adb_cms/skill.yaml');
    await runAndWait(app, { trigger: 'cli', siteIds: ['adb_cms'] });
    const tables = await app.repo.query<{ name: string }>(`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()`);
    expect(tables.length).toBeGreaterThan(10);
    const rows: unknown[] = [];
    for (const t of tables) rows.push(await app.repo.query(`SELECT * FROM ${t.name}`));
    const dump = JSON.stringify(rows);
    const files = readdirSync(app.tmp, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())
      .map((f) => readFileSync(path.join(f.parentPath ?? (f as unknown as { path: string }).path, f.name), 'utf8')).join('\n');
    for (const secret of ['test-key', process.env.LLM_API_KEY, process.env.OPENAI_API_KEY].filter(Boolean) as string[]) {
      expect(dump).not.toContain(secret);
      expect(files).not.toContain(secret);
    }
    expect(dump).not.toMatch(/set-cookie|authorization:/i);
  });
});
