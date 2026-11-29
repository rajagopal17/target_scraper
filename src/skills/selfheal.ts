import yaml from 'js-yaml';
import type { BudgetGuard } from '../core/budget.js';
import type { DriftClass } from '../core/errors.js';
import { nowIso } from '../core/types.js';
import type { PageSnapshot } from '../browser/types.js';
import type { LlmProvider } from '../llm/types.js';
import { proposeListing } from './discovery.js';
import { proposalToListing } from './proposal.js';
import { validateSkill, type SkillFile } from './schema.js';
import type { DriftSignal } from './types.js';

/** auth > navigation > selector. */
export function classifyDrift(signals: DriftSignal[]): DriftClass | null {
  if (signals.some((s) => s.kind === 'auth')) return 'auth';
  if (signals.some((s) => s.kind === 'navigation')) return 'navigation';
  if (signals.some((s) => s.kind === 'selector')) return 'selector';
  return null;
}

/**
 * F14 SelfHealAgent: smart tier gets the old `listing` section, the failing selectors and the current page skeleton,
 * proposes a patched `listing`, validated by execution. Returns a full patched skill or null.
 */
export async function selfHeal(
  llm: LlmProvider, skill: SkillFile, signals: DriftSignal[], snap: PageSnapshot,
  ctx: { runId: string; siteId: string; budget?: BudgetGuard; skillVersion?: number }, model: string,
): Promise<SkillFile | null> {
  const failing = signals.flatMap((s) => s.selectors ?? []).filter(Boolean);
  const preface = `The site changed and the existing listing recipe broke. Keep what still works; fix what is broken.
old listing section (YAML):
${yaml.dump(skill.listing)}
failing selectors: ${failing.join(', ') || '(unknown)'}
drift signals: ${signals.map((s) => s.detail).join('; ')}`;
  const proposal = await proposeListing(llm, snap, ctx, 'selfheal', preface);
  if (!proposal) return null;
  const listing = { ...proposalToListing(proposal), pagination: { ...proposalToListing(proposal).pagination, max_pages: skill.listing.pagination.max_pages } };
  const navigation = skill.navigation.map((s) =>
    s.action === 'wait_for' && s.selector === skill.listing.item_selector ? { ...s, selector: listing.item_selector! } : s);
  const drift = skill.drift_signatures.filter((d) => d.type !== 'selector_present' || !failing.includes(d.selector));
  return validateSkill({
    ...skill,
    navigation,
    listing,
    drift_signatures: drift,
    generated_by: { origin: 'selfheal', model, at: nowIso() },
    notes: `${skill.notes ?? ''} | selfheal from v${skill.version}: ${proposal.notes}`.trim(),
  });
}
