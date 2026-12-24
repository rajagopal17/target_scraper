import type { Repository } from '../db/repository.js';

export type AuditEventName =
  | 'credential_read' | 'skill_drafted' | 'skill_approved' | 'skill_retired' | 'skill_used_unapproved'
  | 'run_started' | 'run_stop_requested' | 'run_finished' | 'site_blocked' | 'api_call' | 'api_auth_failed' | 'api_rate_limited' | 'lock_takeover';

export interface AuditEvent {
  event: AuditEventName;
  actor?: string | null;
  siteId?: string | null;
  runId?: string | null;
  details?: Record<string, unknown>;
}

/** Writes audit events to the `audit_log` table. Never pass secret values in `details`. */
export class AuditLogger {
  constructor(private readonly repo: Repository) {}
  async record(e: AuditEvent): Promise<void> {
    await this.repo.insertAudit(e);
  }
}
