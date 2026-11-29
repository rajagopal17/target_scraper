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
  load(siteId: string, version: number): LoadedSkill {
    const row = this.repo.getSkillVersion(siteId, version);
    if (!row) throw new NotFoundError(`skill ${siteId} v${version}`);
    let text: string;
    try {
      text = readFileSync(this.absPath(row.file_path), 'utf8');
    } catch (e) {
      throw new SkillIntegrityError(`skill file missing for ${siteId} v${version}: ${(e as Error).message}`);
    }
    if (sha256(text) !== row.file_sha256) {
      this.repo.upsertAttention('skill_integrity', siteId, `v${version}`, `skill file ${row.file_path} failed sha256 verification; refusing to use it`);
      throw new SkillIntegrityError(`skill ${siteId} v${version} failed sha256 verification`);
    }
    return { skill: parseSkillYaml(text), row, yaml: text };
  }

  latestApproved(siteId: string): LoadedSkill | null {
    const row = this.repo.latestSkillByStatus(siteId, 'approved');
    return row ? this.load(siteId, row.version) : null;
  }

  latestDraft(siteId: string): LoadedSkill | null {
    const row = this.repo.latestSkillByStatus(siteId, 'draft');
    return row ? this.load(siteId, row.version) : null;
  }

  list(siteId: string): SkillVersionRow[] {
    return this.repo.listSkillVersions(siteId);
  }

  /** New monotonic version: writes YAML + row + attention item; returns the version number. */
  saveDraft(siteId: string, skill: Omit<SkillFile, 'version'> & { version?: number },
    origin: 'discovery' | 'selfheal' | 'manual', dryRunReport: unknown, opts: { credentialValues?: string[]; notes?: string } = {}): number {
    const version = this.repo.nextSkillVersion(siteId);
    const full = validateSkill({ ...skill, site_id: siteId, version }, { credentialValues: opts.credentialValues });
    const yaml = dumpSkillYaml(full);
    const rel = this.relPath(siteId, version);
    mkdirSync(path.dirname(this.absPath(rel)), { recursive: true });
    writeFileSync(this.absPath(rel), yaml, 'utf8');
    this.repo.insertSkillVersion({
      site_id: siteId, version, status: 'draft', origin, file_path: rel, file_sha256: sha256(yaml),
      dry_run_report: dryRunReport === undefined ? null : JSON.stringify(dryRunReport), notes: opts.notes ?? null,
    });
    this.repo.upsertAttention('skill_awaiting_approval', siteId, `v${version}`,
      `${origin} drafted skill ${siteId} v${version}; review GET /api/v1/skills/${siteId}/${version} then approve`);
    this.audit.record({ event: 'skill_drafted', siteId, details: { version, origin } });
    if (!this.repo.latestSkillByStatus(siteId, 'approved')) this.repo.setSiteStatus(siteId, 'needs_approval');
    return version;
  }

  approve(siteId: string, version: number, approvedBy: string, notes?: string): void {
    const row = this.repo.getSkillVersion(siteId, version);
    if (!row) throw new NotFoundError(`skill ${siteId} v${version}`);
    if (row.status !== 'draft') throw new ValidationError(`skill ${siteId} v${version} is ${row.status}, only drafts can be approved`);
    this.load(siteId, version); // integrity check before approval
    this.repo.db.transaction(() => {
      const prev = this.repo.latestSkillByStatus(siteId, 'approved');
      if (prev) {
        this.repo.setSkillStatus(siteId, prev.version, 'retired', undefined, `superseded by v${version}`);
        this.audit.record({ event: 'skill_retired', actor: approvedBy, siteId, details: { version: prev.version, supersededBy: version } });
      }
      this.repo.setSkillStatus(siteId, version, 'approved', approvedBy, notes);
      const diff = prev ? this.diff(siteId, prev.version, version) : null;
      this.audit.record({ event: 'skill_approved', actor: approvedBy, siteId, details: { version, notes, previous: prev?.version ?? null, diff } });
      this.repo.autoResolveAttention(siteId, ['skill_awaiting_approval'], `v${version}`);
      const site = this.repo.getSite(siteId);
      if (site && (site.status === 'new' || site.status === 'needs_approval')) this.repo.setSiteStatus(siteId, 'ready');
    })();
  }

  reject(siteId: string, version: number, by: string, notes: string): void {
    const row = this.repo.getSkillVersion(siteId, version);
    if (!row) throw new NotFoundError(`skill ${siteId} v${version}`);
    if (row.status === 'retired') return;
    this.repo.setSkillStatus(siteId, version, 'retired', by, notes);
    this.audit.record({ event: 'skill_retired', actor: by, siteId, details: { version, notes, rejected: true } });
    this.repo.autoResolveAttention(siteId, ['skill_awaiting_approval'], `v${version}`);
  }

  yaml(siteId: string, version: number): string {
    return this.load(siteId, version).yaml;
  }

  diff(siteId: string, vA: number, vB: number): string {
    const a = this.load(siteId, vA).yaml;
    const b = this.load(siteId, vB).yaml;
    return createTwoFilesPatch(`${siteId}/v${vA}.yaml`, `${siteId}/v${vB}.yaml`, a, b);
  }
}
