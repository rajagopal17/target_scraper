import { describe, expect, it } from 'vitest';
import { RunInProgressError } from '../../src/core/errors.js';
import { parseSkillYaml } from '../../src/skills/schema.js';
import type { SiteInput } from '../../src/config/schema.js';
import { ADB_SITE, adbPages, fixture, makeTestApp, runAndWait, testConfig, UNW_SITE } from '../helpers/app.js';
import { FakeFetcher } from '../helpers/fake-session.js';
import { classifyFromPrompt } from '../helpers/llm.js';

type SiteRun = { site_id: string; status: string; counts: Record<string, number>; error: string | null };

describe('run orchestrator (F15)', () => {
  it('a concurrent run is rejected', async () => {
    const app = makeTestApp({ pages: adbPages() });
    app.approveSkillFile('adb_cms', 'adb_cms/skill.yaml');
    const { runId } = app.orchestrator.startRun({ trigger: 'api' });
    expect(() => app.orchestrator.startRun({ trigger: 'api' })).toThrow(RunInProgressError);
    await app.orchestrator.waitForRun(runId);
    expect(app.repo.currentLock()).toBeNull();
  });

  it("passes a site's requestDelayMs override to its browser session (default otherwise)", async () => {
    const slow: SiteInput = { ...ADB_SITE, budgetOverrides: { requestDelayMs: [8000, 12000] } };
    const app = makeTestApp({ pages: adbPages(), sites: [slow] });
    app.approveSkillFile('adb_cms', 'adb_cms/skill.yaml');
    await runAndWait(app, { trigger: 'cli' });
    expect(app.fetcher.openOptions.map((o) => o.requestDelayMs)).toEqual([[8000, 12000]]);

    const plain = makeTestApp({ pages: adbPages() });
    plain.approveSkillFile('adb_cms', 'adb_cms/skill.yaml');
    await runAndWait(plain, { trigger: 'cli', siteIds: ['adb_cms'] });
    expect(plain.fetcher.openOptions[0].requestDelayMs).toEqual([0, 0]); // testConfig default
  });

  it('one site throwing does not stop the next', async () => {
    const pages = adbPages();
    const fetcher = new FakeFetcher(pages, { entries: [] }, (siteId) => { if (siteId === 'aaa_broken') throw new Error('boom'); });
    const broken: SiteInput = { ...ADB_SITE, id: 'aaa_broken', name: 'Broken' };
    const app = makeTestApp({ fetcher, sites: [broken, ADB_SITE] });
    const skill = parseSkillYaml(fixture('adb_cms/skill.yaml'));
    app.store.approve('aaa_broken', app.store.saveDraft('aaa_broken', { ...skill, site_id: 'aaa_broken' }, 'manual', null), 't');
    app.approveSkillFile('adb_cms', 'adb_cms/skill.yaml');
    const run = await runAndWait(app, { trigger: 'cli' });
    const srs = run.site_runs as SiteRun[];
    expect(srs.find((s) => s.site_id === 'aaa_broken')!.status).toBe('error');
    expect(srs.find((s) => s.site_id === 'adb_cms')!.status).toBe('ok');
    expect(run.status).toBe('completed_with_errors');
  });

  it('shutdown (SIGTERM) aborts and leaves no lock behind', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const app = makeTestApp({ pages: adbPages(), respond: (req) => gate.then(() => classifyFromPrompt(req.user)) as never });
    app.approveSkillFile('adb_cms', 'adb_cms/skill.yaml');
    const { runId } = app.orchestrator.startRun({ trigger: 'api' });
    await new Promise((r) => setTimeout(r, 50));
    const stopping = app.orchestrator.shutdown(5000);
    release();
    await stopping;
    expect(app.repo.currentLock()).toBeNull();
    const run = app.repo.getRun(runId)!;
    expect(['aborted', 'completed_with_errors', 'completed']).toContain(run.status);
  });

  it('run-level token cap stops later sites (skipped)', async () => {
    const pages = { ...adbPages() };
    const second: SiteInput = { ...ADB_SITE, id: 'zzz_second', name: 'Second' };
    const app = makeTestApp({ pages, sites: [ADB_SITE, second] });
    app.config.budgets.globalCaps.llmTokensPerRun = 9000; // first site's single batch reservation fits, nothing after
    app.approveSkillFile('adb_cms', 'adb_cms/skill.yaml');
    const skill = parseSkillYaml(fixture('adb_cms/skill.yaml'));
    app.store.approve('zzz_second', app.store.saveDraft('zzz_second', { ...skill, site_id: 'zzz_second' }, 'manual', null), 't');
    const run = await runAndWait(app, { trigger: 'cli' });
    const srs = run.site_runs as SiteRun[];
    expect(srs.find((s) => s.site_id === 'adb_cms')!.status).toBe('budget_exceeded');
    expect(srs.find((s) => s.site_id === 'zzz_second')!.status).toBe('skipped');
  });

  it('hot-reloads LLM model config on the next run without a restart', async () => {
    const app = makeTestApp({ pages: adbPages() });
    app.approveSkillFile('adb_cms', 'adb_cms/skill.yaml');
    const changed = structuredClone(app.config);
    changed.llm.cheap.model = 'gpt-hot-reloaded';
    (app.orchestrator as unknown as { d: { loadConfig: () => unknown } }).d.loadConfig = () => changed;
    await runAndWait(app, { trigger: 'cli', siteIds: ['adb_cms'] });
    const models = app.repo.db.prepare(`SELECT DISTINCT model FROM extraction_log WHERE model != 'prefilter'`).all() as { model: string }[];
    expect(models.map((m) => m.model)).toEqual(['gpt-hot-reloaded']);
  });

  it('dry run writes no projects', async () => {
    const app = makeTestApp({ pages: adbPages() });
    app.approveSkillFile('adb_cms', 'adb_cms/skill.yaml');
    const run = await runAndWait(app, { trigger: 'api', siteIds: ['adb_cms'], dryRun: true });
    expect(run.dry_run).toBe(true);
    expect(app.repo.queryProjects({ status: 'all' }).total).toBe(0);
  });
});

describe('drift handling (F14)', () => {
  it('selector drift → self-heal draft used once, flagged unapproved_recipe', async () => {
    const pages: Record<string, string> = {
      'https://t.org/tenders': fixture('selfheal/new.html'),
      'https://t.org/t/1': '<main><p>Baseline survey details</p></main>',
      'https://t.org/t/2': '<main><p>Training details</p></main>',
      'https://t.org/t/3': '<main><p>Evaluation details</p></main>',
    };
    const site: SiteInput = { id: 'tenders', name: 'T', entryUrl: 'https://t.org/tenders', auth: 'none', attachments: false, enabled: true };
    const proposal = {
      item_selector: 'article.card', sort: 'unknown',
      pagination: { type: 'none', selector: null, url_param_name: null, url_param_start: null },
      fields: {
        project_name: { selector: 'h2.card-title a', attr: 'text', formats: null },
        related_url: { selector: 'h2.card-title a', attr: 'href', formats: null },
        deadline: { selector: 'time', attr: 'text', formats: null },
        location: null, published_date: null, sector: null, expertise: null, consultant_type: null, engagement_period_months: null,
      },
      detail_open: 'never', content_selector: null, landmark_selector: '#list', landmark_text: 'Open tenders', notes: 'cards layout',
    };
    const app = makeTestApp({
      pages, sites: [site],
      respond: (req) => (req.schemaName === 'listing_proposal' ? proposal : classifyFromPrompt(req.user)),
    });
    const old = {
      site_id: 'tenders', version: 1, tier: 3, generated_by: { origin: 'manual', model: 'none', at: 'x' }, auth: { type: 'none' },
      navigation: [{ action: 'goto', url: 'https://t.org/tenders' }],
      listing: { source: 'html', item_selector: 'div.tender', sort: 'unknown', pagination: { type: 'none', max_pages: 1 },
        fields: { project_name: { selector: 'h3.t a' }, related_url: { selector: 'h3.t a', attr: 'href' }, deadline: { selector: 'span.d', parse: 'date' } } },
      detail: { open: 'never' }, drift_signatures: [{ type: 'selector_present', selector: '#list' }, { type: 'min_items', value: 1 }],
    };
    app.store.approve('tenders', app.store.saveDraft('tenders', old as never, 'manual', null), 't');
    const run = await runAndWait(app, { trigger: 'cli' });
    const sr = (run.site_runs as SiteRun[])[0];
    expect(sr.status).toBe('unapproved_recipe');
    expect(sr.counts.new).toBe(3);
    const versions = app.store.list('tenders');
    expect(versions.find((v) => v.version === 2)).toMatchObject({ status: 'draft', origin: 'selfheal' });
    expect(app.store.latestApproved('tenders')!.skill.version).toBe(1); // approved stays current
    expect(app.repo.listAttention().map((a) => a.kind)).toContain('unapproved_recipe_used');
    expect(app.repo.listAudit().map((a) => a.event)).toContain('skill_used_unapproved');
  });

  it('navigation drift (landmark missing) stops the site without calling the LLM', async () => {
    const pages = adbPages();
    pages['https://cms.adb.org/consulting?page=1'] = '<html><body><main><h1>Maintenance</h1></main></body></html>';
    const app = makeTestApp({ pages });
    app.approveSkillFile('adb_cms', 'adb_cms/skill.yaml');
    const run = await runAndWait(app, { trigger: 'cli', siteIds: ['adb_cms'] });
    expect((run.site_runs as SiteRun[])[0].status).toBe('drift_stopped');
    expect(app.transport.calls).toHaveLength(0);
    expect(app.repo.listAttention().map((a) => a.kind)).toContain('drift_stopped');
  });

  it('auth drift (login form changed) stops without calling the LLM and never leaks credentials', async () => {
    const site: SiteInput = { id: 'private_portal', name: 'P', entryUrl: 'https://p.org/', auth: 'form', credentialRef: 'PORTAL', attachments: false, enabled: true };
    const pages = { 'https://p.org/login': '<form><input id="email-v2"><input type="password" id="pw"></form>' };
    const creds = { get: async () => ({ username: 'portal-user-77', password: 'Pa55word!xyz' }) };
    const app = makeTestApp({ pages, sites: [site], credentials: creds });
    const skill = {
      site_id: 'private_portal', version: 1, tier: 3, generated_by: { origin: 'manual', model: 'none', at: 'x' },
      auth: { type: 'form', login_url: 'https://p.org/login', success_check: { selector: 'a.logout' },
        steps: [{ action: 'fill', selector: '#email', value: '{{cred.username}}' }, { action: 'fill', selector: '#pw', value: '{{cred.password}}' }, { action: 'click', selector: 'button[type=submit]' }] },
      navigation: [{ action: 'goto', url: 'https://p.org/list' }],
      listing: { source: 'html', item_selector: 'li', pagination: { type: 'none' }, fields: { project_name: { selector: 'a' }, related_url: { selector: 'a', attr: 'href' } } },
    };
    app.store.approve('private_portal', app.store.saveDraft('private_portal', skill as never, 'manual', null, { credentialValues: ['Pa55word!xyz'] }), 't');
    const run = await runAndWait(app, { trigger: 'cli' });
    expect((run.site_runs as SiteRun[])[0].status).toBe('drift_stopped');
    expect(app.transport.calls).toHaveLength(0);
    const dump = JSON.stringify([app.repo.listAudit(), app.repo.listAttention(), run]);
    expect(dump).not.toContain('Pa55word!xyz');
    expect(dump).not.toContain('portal-user-77');
  });

  it('missing credentials → auth_failed with no retry', async () => {
    const site: SiteInput = { id: 'private_portal', name: 'P', entryUrl: 'https://p.org/', auth: 'form', credentialRef: 'NOT_SET', attachments: false, enabled: true };
    const pages = { 'https://p.org/login': '<form><input id="email"><input type="password" id="pw"></form>' };
    const app = makeTestApp({ pages, sites: [site] });
    const skill = {
      site_id: 'private_portal', version: 1, tier: 3, generated_by: { origin: 'manual', model: 'none', at: 'x' },
      auth: { type: 'form', login_url: 'https://p.org/login', success_check: { selector: 'a.logout' }, steps: [{ action: 'fill', selector: '#email', value: '{{cred.username}}' }] },
      navigation: [{ action: 'goto', url: 'https://p.org/list' }],
      listing: { source: 'html', item_selector: 'li', pagination: { type: 'none' }, fields: {} },
    };
    app.store.approve('private_portal', app.store.saveDraft('private_portal', skill as never, 'manual', null), 't');
    const run = await runAndWait(app, { trigger: 'cli' });
    expect((run.site_runs as SiteRun[])[0].status).toBe('auth_failed');
    expect(app.repo.getSite('private_portal')!.status).toBe('auth_failed');
    // next scheduled run skips the site
    const run2 = await runAndWait(app, { trigger: 'cron' });
    expect((run2.site_runs as SiteRun[])[0].status).toBe('skipped');
  });

  it('bot challenge → site blocked, no bypass', async () => {
    const pages = adbPages();
    pages['https://cms.adb.org/consulting?page=1'] = '<html><head><title>Just a moment...</title></head><body></body></html>';
    const app = makeTestApp({ pages, sites: [ADB_SITE, UNW_SITE] });
    app.approveSkillFile('adb_cms', 'adb_cms/skill.yaml');
    const run = await runAndWait(app, { trigger: 'cli', siteIds: ['adb_cms'] });
    expect((run.site_runs as SiteRun[])[0].status).toBe('blocked');
    expect(app.repo.getSite('adb_cms')!.status).toBe('blocked');
  });
});

describe('per-site cooldown (D15)', () => {
  const app10 = () => makeTestApp({ pages: adbPages(), sites: [ADB_SITE], config: testConfig((c) => { c.cooldownHours = 10; }) });

  it('a site that finished OK < 10h ago is skipped with an IST message; --force and dry runs bypass it', async () => {
    const app = app10();
    app.approveSkillFile('adb_cms', 'adb_cms/skill.yaml');
    const first = await runAndWait(app, { trigger: 'cli' });
    expect((first.site_runs as SiteRun[])[0].status).toBe('ok');
    const calls = app.transport.calls.length;

    const second = (await runAndWait(app, { trigger: 'cli' })).site_runs as SiteRun[];
    expect(second[0].status).toBe('skipped');
    expect(second[0].error).toMatch(/^last successful run \d{4}-\d{2}-\d{2} \d{2}:\d{2} IST \(0\.0h ago\); cooldown 10h, next allowed after .* IST; skipping \(use --force to override\)$/);
    expect(app.transport.calls.length).toBe(calls);                       // no tokens spent

    expect(((await runAndWait(app, { trigger: 'cli', dryRun: true })).site_runs as SiteRun[])[0].status).toBe('ok');
    expect(((await runAndWait(app, { trigger: 'cli', force: true })).site_runs as SiteRun[])[0].status).toBe('ok');
  });

  it('a failed run does not start the cooldown', async () => {
    const pages = adbPages();
    pages['https://cms.adb.org/consulting?page=1'] = (pages['https://cms.adb.org/consulting?page=1'] as string).replace(/table class="results"/, 'table class="results-v2"');
    const app = makeTestApp({ pages, sites: [ADB_SITE], config: testConfig((c) => { c.cooldownHours = 10; }) });
    app.approveSkillFile('adb_cms', 'adb_cms/skill.yaml');
    await runAndWait(app, { trigger: 'cli' });                            // drift → not ok
    app.fetcher.pages = adbPages();
    const r = (await runAndWait(app, { trigger: 'cli' })).site_runs as SiteRun[];
    expect(r[0].status).not.toBe('skipped');
  });
});
