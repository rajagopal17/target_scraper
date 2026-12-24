import { z } from 'zod';

const int = z.number().int().nonnegative();

export const SiteBudgetSchema = z.object({
  listingPages: int,
  detailPages: int,
  navRetries: int,
  loginAttempts: int,
  llmCalls: int,
  llmTokens: int,
  selfHealAttempts: int,
  wallClockSec: int,
  requestDelayMs: z.tuple([int, int]),
}).strict();
export type SiteBudget = z.infer<typeof SiteBudgetSchema> & { totalPages?: number };

export const BudgetOverridesSchema = SiteBudgetSchema.partial();
export type BudgetOverrides = z.infer<typeof BudgetOverridesSchema>;

export const GlobalCapsSchema = z.object({
  listingPages: int,
  detailPages: int,
  navRetries: int,
  loginAttempts: int,
  llmCalls: int,
  llmTokensPerSite: int,
  llmTokensPerRun: int,
  wallClockSecPerRun: int,
}).strict();
export type GlobalCaps = z.infer<typeof GlobalCapsSchema>;

const TierSchema = z.object({
  provider: z.enum(['openai', 'anthropic', 'fake']),
  model: z.string().min(1),
  maxOutputTokens: z.number().int().positive(),
  /**
   * For reasoning models. gpt-5 / gpt-5-mini: minimal | low | medium | high. gpt-5.4 family: none | low | medium | high | xhigh.
   * The API rejects a value the model does not support. Reasoning tokens count toward maxOutputTokens.
   */
  reasoningEffort: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']).optional(),
});

export const ScraperConfigSchema = z.object({
  timezone: z.string().min(1),
  schedule: z.string().min(1),
  api: z.object({
    port: z.number().int().positive(),
    apiKeyEnv: z.string().min(1),
    /** Per API key unless noted. Counted in memory; a restart resets the windows. */
    rateLimit: z.object({
      requestsPerMinute: z.number().int().positive().default(120),
      runsPerHour: z.number().int().positive().default(6),          // POST /runs and /sites/:id/discover
      authFailuresPerMinute: z.number().int().positive().default(20), // per client IP
      selectsPerHour: z.number().int().positive().default(20),        // POST /projects/select
    }).default({}),
    /** POST /projects/select ("Ask AI"): LLM picks projects matching a free-text need. Uses the cheap tier. */
    select: z.object({
      enabled: z.boolean().default(true),
      dailyUsd: z.number().positive().default(2),        // rolling 24 h, all keys together
      maxRows: z.number().int().positive().max(5000).default(1500),
      maxConcurrent: z.number().int().positive().default(2), // across keys; one per key
      timeoutSec: z.number().int().positive().default(180),
    }).default({}),
  }),
  db: z.object({
    /** Env var holding the Postgres URL (postgres://user:password@host:5432/db). The URL itself never goes in YAML. */
    urlEnv: z.string().min(1).default('DATABASE_URL'),
    schema: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/).default('public'),
    poolMax: z.number().int().min(1).max(50).default(10),
  }).default({}),
  /**
   * Topics (Trending projects): runs only in the separate `topics` container (src/topics/main.ts). The scraper
   * itself never reads these settings except `enabled` for GET /topics. TOPICS_ENABLED=false overrides enabled.
   */
  topics: z.object({
    enabled: z.boolean().default(true),
    schedule: z.string().min(1).default('30 5 * * *'),     // after the scrape; waits while a run is still going
    refitWeekday: z.number().int().min(0).max(6).default(1), // 1 = Monday: full re-fit; other days only assign new calls
    model: z.string().min(1).default('Xenova/all-MiniLM-L6-v2'),
    minTopicSize: z.number().int().min(2).default(5),
    topN: z.number().int().min(1).max(50).default(10),
    dailyUsd: z.number().nonnegative().default(0.1),        // topic naming only; separate from select's cap
  }).default({}),
  /** Folder for downloaded feed files and the UI's spend file (not the database any more). */
  dataDir: z.string().min(1).default('data'),
  contextFile: z.string().min(1),
  llm: z.object({
    cheap: TierSchema,
    smart: TierSchema,
    pricing: z.record(z.object({
      input: z.number().nonnegative(),
      output: z.number().nonnegative(),
      cachedInput: z.number().nonnegative().optional(),
    })).default({}),
  }),
  budgets: z.object({
    perSiteDefault: SiteBudgetSchema,
    globalCaps: GlobalCapsSchema,
    discovery: z.object({ pages: int, llmTokens: int }),
  }),
  prefilter: z.object({
    excludeKeywords: z.array(z.string()),
    includeOverrideKeywords: z.array(z.string()),
  }),
  pdf: z.object({
    maxPerProject: int,
    maxPages: int,
    maxChars: int,
    namePattern: z.string(),
  }),
  userAgent: z.string().min(1),
  /** A site that finished OK less than this many hours ago is skipped (token guard); `force` overrides. 0 = off. */
  cooldownHours: z.number().nonnegative().default(10),
});
export type ScraperConfig = z.infer<typeof ScraperConfigSchema>;

export const SiteIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{1,62}$/, 'id must be a lowercase slug');

export const SiteInputSchema = z.object({
  id: SiteIdSchema,
  name: z.string().min(1),
  entryUrl: z.string().url(),
  hint: z.string().optional(),
  /** skill: skill-file driven scraping (discovery → approved recipe). csv_feed: deterministic CSV export importer (src/feeds). */
  kind: z.enum(['skill', 'csv_feed']).optional(), // absent = 'skill'
  auth: z.enum(['none', 'form', 'optional']).default('none'),
  credentialRef: z.string().regex(/^[A-Z0-9_]+$/, 'credentialRef must be UPPER_SNAKE').optional(),
  attachments: z.boolean().default(false),
  enabled: z.boolean().default(true),
  budgetOverrides: BudgetOverridesSchema.optional(),
}).superRefine((s, ctx) => {
  if (s.auth !== 'none' && !s.credentialRef) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['credentialRef'], message: 'credentialRef is required when auth != none' });
  }
});
export type SiteInput = z.infer<typeof SiteInputSchema>;

export const SitesFileSchema = z.array(SiteInputSchema);

export type SiteStatus = 'new' | 'ready' | 'needs_approval' | 'blocked' | 'auth_failed' | 'needs_manual_login';

export interface Site extends SiteInput {
  status: SiteStatus;
  createdAt: string;
  updatedAt: string;
}
