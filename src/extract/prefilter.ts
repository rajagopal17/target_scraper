export interface PrefilterConfig { excludeKeywords: string[]; includeOverrideKeywords: string[]; }

export interface PrefilterResult { excluded: boolean; keyword?: string; override?: string; }

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const compile = (kw: string) => new RegExp(`(^|[^\\p{L}\\p{N}])${escape(kw.toLowerCase())}($|[^\\p{L}\\p{N}])`, 'u');

/** Zero-token keyword pre-filter (SPEC 11.1). */
export class Prefilter {
  private readonly exclude: [string, RegExp][];
  private readonly include: [string, RegExp][];
  constructor(cfg: PrefilterConfig) {
    this.exclude = cfg.excludeKeywords.map((k) => [k, compile(k)]);
    this.include = cfg.includeOverrideKeywords.map((k) => [k, compile(k)]);
  }
  check(projectName: string | null | undefined, listingText: string): PrefilterResult {
    const text = `${projectName ?? ''} ${listingText}`.toLowerCase();
    const hit = this.exclude.find(([, re]) => re.test(text));
    if (!hit) return { excluded: false };
    const ov = this.include.find(([, re]) => re.test(text));
    if (ov) return { excluded: false, keyword: hit[0], override: ov[0] };
    return { excluded: true, keyword: hit[0] };
  }
}
