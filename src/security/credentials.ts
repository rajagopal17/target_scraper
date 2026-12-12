import { ConfigError, CredentialMissingError } from '../core/errors.js';
import type { AuditLogger } from '../log/audit.js';

export interface Credential { username: string; password: string; extra?: Record<string, string>; }

export interface CredentialContext { siteId?: string; runId?: string; }

export interface CredentialProvider {
  get(ref: string, ctx?: CredentialContext): Promise<Credential>;
}

/** ref "ADB_CMS" → env CRED_ADB_CMS_USERNAME / CRED_ADB_CMS_PASSWORD (+ CRED_ADB_CMS_EXTRA_<K>). */
export class EnvCredentialProvider implements CredentialProvider {
  constructor(private readonly audit: AuditLogger | null, private readonly env: NodeJS.ProcessEnv = process.env) {}

  async get(ref: string, ctx: CredentialContext = {}): Promise<Credential> {
    const prefix = `CRED_${ref}_`;
    const username = this.env[`${prefix}USERNAME`];
    const password = this.env[`${prefix}PASSWORD`];
    await this.audit?.record({ event: 'credential_read', siteId: ctx.siteId, runId: ctx.runId, details: { ref, found: !!(username && password) } });
    if (!username || !password) throw new CredentialMissingError(ref);
    const extra: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.env)) {
      if (k.startsWith(`${prefix}EXTRA_`) && v) extra[k.slice(`${prefix}EXTRA_`.length).toLowerCase()] = v;
    }
    return { username, password, extra };
  }
}

export function createCredentialProvider(audit: AuditLogger | null, kind = process.env.CREDENTIAL_PROVIDER ?? 'env'): CredentialProvider {
  switch (kind) {
    case 'env': return new EnvCredentialProvider(audit);
    default: throw new ConfigError(`CREDENTIAL_PROVIDER "${kind}" is not implemented yet (supported: env)`);
  }
}

/** Credential values seen in this process, so guards can check that they never leak into LLM input/files. */
export class SecretRegistry {
  private readonly values = new Set<string>();
  add(c: Credential): void {
    for (const v of [c.username, c.password, ...Object.values(c.extra ?? {})]) if (v && v.length >= 4) this.values.add(v);
  }
  containsSecret(text: string): boolean {
    for (const v of this.values) if (text.includes(v)) return true;
    return false;
  }
  all(): string[] { return [...this.values]; }
}
