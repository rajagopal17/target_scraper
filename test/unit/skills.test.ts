import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SkillIntegrityError, ValidationError } from '../../src/core/errors.js';
import { jsonPath } from '../../src/skills/extract-items.js';
import { parseSkillYaml, renderTemplate, validateSkill } from '../../src/skills/schema.js';
import { classifyDrift } from '../../src/skills/selfheal.js';
import { fixture, makeTestApp } from '../helpers/app.js';

const base = () => parseSkillYaml(fixture('adb_cms/skill.yaml'));

describe('skill schema (F9)', () => {
  it('parses the synthetic skill files', async () => {
    expect(base().listing.item_selector).toBe('table.results tbody tr');
    expect(parseSkillYaml(fixture('unwomen_pi/skill.yaml')).attachments.enabled).toBe(true);
  });

  it('rejects unknown placeholders', async () => {
    const s = base();
    s.navigation[0].url = 'https://x.org/{{env.HOME}}';
    expect(() => validateSkill(s)).toThrow(/unknown placeholder/);
  });

  it('accepts credential placeholders but rejects credential literals', async () => {
    const s = {
      ...base(),
      auth: { type: 'form', login_url: 'https://x.org/login', success_check: { selector: 'a.logout' },
        steps: [{ action: 'fill', selector: '#u', value: '{{cred.username}}' }, { action: 'fill', selector: '#p', value: '{{cred.password}}' }] },
    };
    expect(() => validateSkill(s, { credentialValues: ['real-pass-123'] })).not.toThrow();
    (s.auth.steps[1] as { value: string }).value = 'real-pass-123';
    expect(() => validateSkill(s, { credentialValues: ['real-pass-123'] })).toThrow(ValidationError);
  });

  it('requires complete form auth', async () => {
    expect(() => validateSkill({ ...base(), auth: { type: 'form' } })).toThrow(/form auth/);
  });

  it('renders templates', async () => {
    expect(renderTemplate('/list?d={{today}}&p={{page}}', { today: '2026-12-01', page: 3 })).toBe('/list?d=2026-12-01&p=3');
  });

  it('mini JSONPath', async () => {
    const data = { data: { rows: [{ t: 'a', l: [{ h: '/1' }] }, { t: 'b', l: [{ h: '/2' }] }] } };
    expect(jsonPath(data, '$.data.rows[*]')).toHaveLength(2);
    expect(jsonPath(data, "$['data'].rows[1].l[0].h")).toEqual(['/2']);
    expect(jsonPath(data, '$.nope[*]')).toEqual([]);
  });

  it('classifies drift: auth > navigation > selector', async () => {
    expect(classifyDrift([{ kind: 'selector', detail: '' }, { kind: 'auth', detail: '' }])).toBe('auth');
    expect(classifyDrift([{ kind: 'selector', detail: '' }, { kind: 'navigation', detail: '' }])).toBe('navigation');
    expect(classifyDrift([{ kind: 'selector', detail: '' }])).toBe('selector');
    expect(classifyDrift([])).toBeNull();
  });
});

describe('skill store (F9)', () => {
  it('versions are monotonic and only one version is approved', async () => {
    const app = await makeTestApp();
    const v1 = await app.store.saveDraft('adb_cms', base(), 'manual', null);
    const v2 = await app.store.saveDraft('adb_cms', base(), 'manual', null);
    expect([v1, v2]).toEqual([1, 2]);
    expect((await app.repo.getSite('adb_cms'))!.status).toBe('needs_approval');
    await app.store.approve('adb_cms', v1, 'alice');
    await app.store.approve('adb_cms', v2, 'bob');
    const rows = await app.store.list('adb_cms');
    expect(rows.filter((r) => r.status === 'approved').map((r) => r.version)).toEqual([2]);
    expect(rows.find((r) => r.version === 1)!.status).toBe('retired');
    expect((await app.repo.getSite('adb_cms'))!.status).toBe('ready');
    expect(await app.store.saveDraft('adb_cms', base(), 'manual', null)).toBe(3);
    const audit = (await app.repo.listAudit()).map((a) => a.event);
    expect(audit).toContain('skill_approved');
    expect(audit).toContain('skill_retired');
  });

  it('approving resolves its skill_awaiting_approval item', async () => {
    const app = await makeTestApp();
    const v = await app.store.saveDraft('adb_cms', base(), 'discovery', { counts: {} });
    expect((await app.repo.listAttention()).filter((a) => a.kind === 'skill_awaiting_approval')).toHaveLength(1);
    await app.store.approve('adb_cms', v, 'alice');
    expect(await app.repo.listAttention()).toHaveLength(0);
  });

  it('refuses a tampered file and raises an attention item', async () => {
    const app = await makeTestApp();
    const v = await app.store.saveDraft('adb_cms', base(), 'manual', null);
    await app.store.approve('adb_cms', v, 'alice');
    appendFileSync(path.join(app.tmp, 'skills', 'adb_cms', `v${v}.yaml`), '\n# edited by hand\n');
    await expect(app.store.latestApproved('adb_cms')).rejects.toBeInstanceOf(SkillIntegrityError);
    expect((await app.repo.listAttention()).map((a) => a.kind)).toContain('skill_integrity');
  });

  it('diff is a unified YAML diff', async () => {
    const app = await makeTestApp();
    await app.store.saveDraft('adb_cms', base(), 'manual', null);
    await app.store.saveDraft('adb_cms', { ...base(), notes: 'changed' }, 'manual', null);
    const d = await app.store.diff('adb_cms', 1, 2);
    expect(d).toMatch(/^-notes: synthetic test skill$/m);
    expect(d).toMatch(/^\+notes: changed$/m);
  });
});
