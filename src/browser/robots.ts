/** Minimal robots.txt evaluator (groups by user-agent; Allow/Disallow longest match; `*` and `$`). */
interface Rule { allow: boolean; pattern: string; }
interface Group { agents: string[]; rules: Rule[]; }

export class Robots {
  private constructor(private readonly groups: Group[], public readonly sitemaps: string[]) {}

  static parse(text: string): Robots {
    const groups: Group[] = [];
    const sitemaps: string[] = [];
    let cur: Group | null = null;
    let lastWasAgent = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line) continue;
      const idx = line.indexOf(':');
      if (idx < 0) continue;
      const key = line.slice(0, idx).trim().toLowerCase();
      const value = line.slice(idx + 1).trim();
      if (key === 'user-agent') {
        if (!cur || !lastWasAgent) {
          cur = { agents: [], rules: [] };
          groups.push(cur);
        }
        cur.agents.push(value.toLowerCase());
        lastWasAgent = true;
        continue;
      }
      lastWasAgent = false;
      if (key === 'sitemap') { sitemaps.push(value); continue; }
      if (!cur) continue;
      if (key === 'disallow') { if (value) cur.rules.push({ allow: false, pattern: value }); }
      else if (key === 'allow') cur.rules.push({ allow: true, pattern: value });
    }
    return new Robots(groups, sitemaps);
  }

  static allowAll(): Robots {
    return new Robots([], []);
  }

  private static matches(pattern: string, path: string): boolean {
    const anchored = pattern.endsWith('$');
    const body = anchored ? pattern.slice(0, -1) : pattern;
    const re = new RegExp(`^${body.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}${anchored ? '$' : ''}`);
    return re.test(path);
  }

  isAllowed(url: string, userAgent: string): boolean {
    let u: URL;
    try { u = new URL(url); } catch { return true; }
    const path = u.pathname + u.search;
    const ua = userAgent.toLowerCase();
    const token = ua.split(/[/\s]/)[0];
    let group = this.groups.find((g) => g.agents.some((a) => a !== '*' && (token.includes(a) || a.includes(token))));
    group ??= this.groups.find((g) => g.agents.includes('*'));
    if (!group) return true;
    let best: Rule | null = null;
    for (const r of group.rules) {
      if (!Robots.matches(r.pattern, path)) continue;
      if (!best || r.pattern.length > best.pattern.length || (r.pattern.length === best.pattern.length && r.allow)) best = r;
    }
    return best ? best.allow : true;
  }
}
