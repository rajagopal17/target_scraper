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
  it('parses the synthetic skill files', () => {
    expect(base().listing.item_selector).toBe('table.results tbody tr');
    expect(parseSkillYaml(fixture('unwomen_pi/skill.yaml')).attachments.enabled).toBe(true);
  });

  it('rejects unknown placeholders', () => {
    const s = base();
    s.navigation[0].url = 'https://x.org/{{env.HOME}}';
    expect(() => validateSkill(s)).toThrow(/unknown placeholder/);
  });

  it('accepts credential placeholders but rejects credential literals', () => {
    const s = {
      ...base(),
      auth: { type: 'form', login_url: 'https://x.org/login', success_check: { selector: 'a.logout' },
        steps: [{ action: 'fill', selector: '#u', value: '{{cred.username}}' }, { action: 'fill', selector: '#p', value: '{{cred.password}}' }] },
    };
    expect(() => validateSkill(s, { credentialValues: ['real-pass-123'] })).not.toThrow();
    (s.auth.steps[1] as { value: string }).value = 'real-pass-123';
    expect(() => validateSkill(s, { credentialValues: ['real-pass-123'] })).toThrow(ValidationError);
  });

  it('requires complete form auth', () => {
    expect(() => validateSkill({ ...base(), auth: { type: 'form' } })).toThrow(/form auth/);
  });

  it('renders templates', () => {
    expect(renderTemplate('/list?d={{today}}&p={{page}}', { today: '2026-12-01', page: 3 })).toBe('/list?d=2026-12-01&p=3');
  });

  it('mini JSONPath', () => {
    const data = { data: { rows: [{ t: 'a', l: [{ h: '/1' }] }, { t: 'b', l: [{ h: '/2' }] }] } };
    expect(jsonPath(data, '$.data.rows[*]')).toHaveLength(2);
    expect(jsonPath(data, "$['data'].rows[1].l[0].h")).toEqual(['/2']);
    expect(jsonPath(data, '$.nope[*]')).toEqual([]);
  });

  it('classifies drift: auth > navigation > selector', () => {
    expect(classifyDrift([{ kind: 'selector', detail: '' }, { kind: 'auth', detail: '' }])).toBe('auth');
    expect(classifyDrift([{ kind: 'selector', detail: '' }, { kind: 'navigation', detail: '' }])).toBe('navigation');
    expect(classifyDrift([{ kind: 'selector', detail: '' }])).toBe('selector');
    expect(classifyDrift([])).toBeNull();
  });
});

describe('skill store (F9)', () => {
  it('versions are monotonic and only one version is approved', () => {
    const app = makeTestApp();
    const v1 = app.store.saveDraft('adb_cms', base(), 'manual', null);
    const v2 = app.store.saveDraft('adb_cms', base(), 'manual', null);
    expect([v1, v2]).toEqual([1, 2]);
    expect(app.repo.getSite('adb_cms')!.status).toBe('needs_approval');
    app.store.approve('adb_cms', v1, 'alice');
    app.store.approve('adb_cms', v2, 'bob');
    const rows = app.store.list('adb_cms');
    expect(rows.filter((r) => r.status === 'approved').map((r) => r.version)).toEqual([2]);
    expect(rows.find((r) => r.version === 1)!.status).toBe('retired');
    expect(app.repo.getSite('adb_cms')!.status).toBe('ready');
    expect(app.store.saveDraft('adb_cms', base(), 'manual', null)).toBe(3);
    const audit = app.repo.listAudit().map((a) => a.event);
    expect(audit).toContain('skill_approved');
    expect(audit).toContain('skill_retired');
  });

  it('approving resolves its skill_awaiting_approval item', () => {
    const app = makeTestApp();
    const v = app.store.saveDraft('adb_cms', base(), 'discovery', { counts: {} });
    expect(app.repo.listAttention().filter((a) => a.kind === 'skill_awaiting_approval')).toHaveLength(1);
    app.store.approve('adb_cms', v, 'alice');
    expect(app.repo.listAttention()).toHaveLength(0);
  });

  it('refuses a tampered file and raises an attention item', () => {
    const app = makeTestApp();
    const v = app.store.saveDraft('adb_cms', base(), 'manual', null);
    app.store.approve('adb_cms', v, 'alice');
    appendFileSync(path.join(app.tmp, 'skills', 'adb_cms', `v${v}.yaml`), '\n# edited by hand\n');
    expect(() => app.store.latestApproved('adb_cms')).toThrow(SkillIntegrityError);
    expect(app.repo.listAttention().map((a) => a.kind)).toContain('skill_integrity');
  });

  it('diff is a unified YAML diff', () => {
    const app = makeTestApp();
    app.store.saveDraft('adb_cms', base(), 'manual', null);
    app.store.saveDraft('adb_cms', { ...base(), notes: 'changed' }, 'manual', null);
    const d = app.store.diff('adb_cms', 1, 2);
    expect(d).toMatch(/^-notes: synthetic test skill$/m);
    expect(d).toMatch(/^\+notes: changed$/m);
  });
});
