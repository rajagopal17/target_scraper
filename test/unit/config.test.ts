import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadContext, parseContext } from '../../src/config/context.js';
import { effectiveBudget, loadConfig, loadSites, parseConfig } from '../../src/config/load.js';
import { ConfigError } from '../../src/core/errors.js';

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'cfg-'));

describe('config loader (F1)', () => {
  it('loads the shipped config and sites', () => {
    const c = loadConfig('config/scraper.config.yaml');
    expect(c.api.port).toBe(8085);
    expect(c.timezone).toBe('Asia/Kolkata');
    const sites = loadSites('config/sites.yaml');
    expect(sites.map((s) => s.id)).toEqual(['adb_cms', 'unwomen_pi', 'ungm', 'grants_gov']);
  });

  it('gives a readable error for invalid YAML', () => {
    const d = tmp();
    const f = path.join(d, 'bad.yaml');
    writeFileSync(f, 'timezone: [unclosed');
    expect(() => loadConfig(f)).toThrow(/Invalid YAML/);
  });

  it('gives a readable error naming the missing field', () => {
    const c = loadConfig('config/scraper.config.yaml') as unknown as Record<string, unknown>;
    delete c.schedule;
    expect(() => parseConfig(c)).toThrow(ConfigError);
    expect(() => parseConfig(c)).toThrow(/schedule/);
  });

  it('requires credentialRef for non-none auth', () => {
    const d = tmp();
    const f = path.join(d, 'sites.yaml');
    writeFileSync(f, '- { id: x_site, name: X, entryUrl: "https://x.org", auth: form }');
    expect(() => loadSites(f)).toThrow(/credentialRef/);
  });

  it('clamps budgets to global caps with a warning', () => {
    const c = loadConfig('config/scraper.config.yaml');
    const r = effectiveBudget(c.budgets.perSiteDefault, c.budgets.globalCaps, { listingPages: 100 }, { detailPages: 999, llmTokens: 9_000_000 });
    expect(r.budget.listingPages).toBe(25);
    expect(r.budget.detailPages).toBe(150);
    expect(r.budget.llmTokens).toBe(500_000);
    expect(r.warnings).toHaveLength(3);
    const ok = effectiveBudget(c.budgets.perSiteDefault, c.budgets.globalCaps, { listingPages: 5 });
    expect(ok.budget.listingPages).toBe(5);
    expect(ok.warnings).toEqual([]);
  });
});

describe('context loader (F1)', () => {
  it('parses the shipped context file', () => {
    const ctx = loadContext('extractor_context.md');
    expect(ctx.columns).toHaveLength(12);
    expect(ctx.columns[0]).toBe('id');
    expect(ctx.contextText).toMatch(/not capital intensive/);
    expect(ctx.hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('tolerates ## headers and case', () => {
    const ctx = parseContext(`## FORMAT\nid,dedup_hash,project_name,location,sector,expertise,consultant_type,\nengagement_period_months,published_date,deadline,related_url,scraped_at\n\n## Context_For_Extraction\nonly consulting\n`);
    expect(ctx.columns).toHaveLength(12);
    expect(ctx.contextText).toBe('only consulting');
  });

  it('fails on a column mismatch (the format is a contract)', () => {
    expect(() => parseContext('#format\nid,project_name\n#context_for_extraction\nx')).toThrow(/columns must be exactly/);
  });

  it('picks up a changed context on the next load (no restart)', () => {
    const d = tmp();
    const f = path.join(d, 'ctx.md');
    const fmt = '#format\nid,dedup_hash,project_name,location,sector,expertise,consultant_type,engagement_period_months,published_date,deadline,related_url,scraped_at\n#context_for_extraction\n';
    writeFileSync(f, `${fmt}first`);
    const a = loadContext(f);
    writeFileSync(f, `${fmt}second`);
    const b = loadContext(f);
    expect(b.contextText).toBe('second');
    expect(a.hash).not.toBe(b.hash);
  });
});
