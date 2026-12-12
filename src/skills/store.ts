import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { NotFoundError, SkillIntegrityError, ValidationError } from '../core/errors.js';
import type { Repository, SkillVersionRow } from '../db/repository.js';
import { sha256 } from '../extract/dedup.js';
import type { AuditLogger } from '../log/audit.js';
import { dumpSkillYaml, parseSkillYaml, validateSkill, type SkillFile } from './schema.js';

export interface LoadedSkill { skill: SkillFile; row: SkillVersionRow; yaml: string; }

export class SkillStore {
  constructor(
    private readonly repo: Repository,
    private readonly skillsDir: string,
    private readonly audit: AuditLogger,
  ) {}

  private relPath(siteId: string, version: number): string {
    return path.posix.join(siteId, `v${version}.yaml`);
  }

  private absPath(rel: string): string {
    return path.join(this.skillsDir, rel);
  }

  /** Load a version and verify its sha256; tampered → attention item + SkillIntegrityError. */
  async load(siteId: string, version: number, repo: Repository = this.repo): Promise<LoadedSkill> {
    const row = await repo.getSkillVersion(siteId, version);
    if (!row) throw new NotFoundError(`skill ${siteId} v${version}`);
    let text: string;
    try {
      text = readFileSync(this.absPath(row.file_path), 'utf8');
    } catch (e) {
      throw new SkillIntegrityError(`skill file missing for ${siteId} v${version}: ${(e as Error).message}`);
    }
    if (sha256(text) !== row.file_sha256) {
      await this.repo.upsertAttention('skill_integrity', siteId, `v${version}`, `skill file ${row.file_path} failed sha256 verification; refusing to use it`);
      throw new SkillIntegrityError(`skill ${siteId} v${version} failed sha256 verification`);
    }
    return { skill: parseSkillYaml(text), row, yaml: text };
  }

  async latestApproved(siteId: string): Promise<LoadedSkill | null> {
    const row = await this.repo.latestSkillByStatus(siteId, 'approved');
    return row ? this.load(siteId, row.version) : null;
  }

  async latestDraft(siteId: string): Promise<LoadedSkill | null> {
    const row = await this.repo.latestSkillByStatus(siteId, 'draft');
    return row ? this.load(siteId, row.version) : null;
  }

  async list(siteId: string): Promise<SkillVersionRow[]> {
    return this.repo.listSkillVersions(siteId);
  }

  /** New monotonic version: writes YAML + row + attention item; returns the version number. */
  async saveDraft(siteId: string, skill: Omit<SkillFile, 'version'> & { version?: number },
    origin: 'discovery' | 'selfheal' | 'manual', dryRunReport: unknown, opts: { credentialValues?: string[]; notes?: string } = {}): Promise<number> {
    return this.repo.tx(async (t) => {
      await t.advisoryLock(`skill:${siteId}`); // two drafts for one site cannot pick the same version
      const version = await t.nextSkillVersion(siteId);
      const full = validateSkill({ ...skill, site_id: siteId, version }, { credentialValues: opts.credentialValues });
      const yaml = dumpSkillYaml(full);
      const rel = this.relPath(siteId, version);
      mkdirSync(path.dirname(this.absPath(rel)), { recursive: true });
      writeFileSync(this.absPath(rel), yaml, 'utf8');
      await t.insertSkillVersion({
        site_id: siteId, version, status: 'draft', origin, file_path: rel, file_sha256: sha256(yaml),
        dry_run_report: dryRunReport === undefined ? null : JSON.stringify(dryRunReport), notes: opts.notes ?? null,
      });
      await t.upsertAttention('skill_awaiting_approval', siteId, `v${version}`,
        `${origin} drafted skill ${siteId} v${version}; review GET /api/v1/skills/${siteId}/${version} then approve`);
      await t.insertAudit({ event: 'skill_drafted', siteId, details: { version, origin } });
      if (!(await t.latestSkillByStatus(siteId, 'approved'))) await t.setSiteStatus(siteId, 'needs_approval');
      return version;
    });
  }

  async approve(siteId: string, version: number, approvedBy: string, notes?: string): Promise<void> {
    const row = await this.repo.getSkillVersion(siteId, version);
    if (!row) throw new NotFoundError(`skill ${siteId} v${version}`);
    if (row.status !== 'draft') throw new ValidationError(`skill ${siteId} v${version} is ${row.status}, only drafts can be approved`);
    await this.load(siteId, version); // integrity check before approval
    await this.repo.tx(async (t) => {
      await t.advisoryLock(`skill:${siteId}`);
      const prev = await t.latestSkillByStatus(siteId, 'approved');
      if (prev) {
        await t.setSkillStatus(siteId, prev.version, 'retired', undefined, `superseded by v${version}`);
        await t.insertAudit({ event: 'skill_retired', actor: approvedBy, siteId, details: { version: prev.version, supersededBy: version } });
      }
      await t.setSkillStatus(siteId, version, 'approved', approvedBy, notes);
      const diff = prev ? await this.diff(siteId, prev.version, version, t) : null;
      await t.insertAudit({ event: 'skill_approved', actor: approvedBy, siteId, details: { version, notes, previous: prev?.version ?? null, diff } });
      await t.autoResolveAttention(siteId, ['skill_awaiting_approval'], `v${version}`);
      const site = await t.getSite(siteId);
      if (site && (site.status === 'new' || site.status === 'needs_approval')) await t.setSiteStatus(siteId, 'ready');
    });
  }

  async reject(siteId: string, version: number, by: string, notes: string): Promise<void> {
    const row = await this.repo.getSkillVersion(siteId, version);
    if (!row) throw new NotFoundError(`skill ${siteId} v${version}`);
    if (row.status === 'retired') return;
    await this.repo.setSkillStatus(siteId, version, 'retired', by, notes);
    await this.audit.record({ event: 'skill_retired', actor: by, siteId, details: { version, notes, rejected: true } });
    await this.repo.autoResolveAttention(siteId, ['skill_awaiting_approval'], `v${version}`);
  }

  async yaml(siteId: string, version: number): Promise<string> {
    return (await this.load(siteId, version)).yaml;
  }

  async diff(siteId: string, vA: number, vB: number, repo: Repository = this.repo): Promise<string> {
    const a = (await this.load(siteId, vA, repo)).yaml;
    const b = (await this.load(siteId, vB, repo)).yaml;
    return createTwoFilesPatch(`${siteId}/v${vA}.yaml`, `${siteId}/v${vB}.yaml`, a, b);
  }
}
