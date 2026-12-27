// SPDX-License-Identifier: Apache-2.0

/**
 * The `compat` flags every model record the PLATFORM prices must carry.
 *
 * This exists as one constant because the reason below is one reason. A rule
 * that has to be remembered at each new construction site is a convention; a
 * constant that every site spreads is a rule.
 *
 * ## Why long cache retention is refused
 *
 * The platform cannot price what it would produce. Anthropic bills a 1h cache
 * write at 2x the input rate, and a `ModelCost` record (`@appstrate/core`,
 * `piTokenCostUsd` in `@appstrate/runner-pi`) carries ONE
 * `cacheWrite` rate, not two. A long-retention write is therefore metered at
 * the short-retention price and the org is under-billed.
 *
 * pi-ai gates every long-retention emission on this single flag —
 * `cache_control.ttl: "1h"` for anthropic-messages, `prompt_cache_retention`
 * for both OpenAI shapes — and reads it as `model.compat?.… ?? true`. Silence
 * is consent: the record has to refuse OUT LOUD. It then resolves each
 * request's retention from `options.cacheRetention` and, failing that,
 * `process.env.PI_CACHE_RETENTION`. Both are reachable by someone the platform
 * does not control — the operator sets the platform's environment, and
 * the CLI runs on the user's own machine — so refusing the
 * option at the boundary is necessary and NOT sufficient. This flag is the
 * sufficient half, and it holds for any value anyone picks.
 *
 * Turning it back on is a pricing change, not a performance tweak: it needs a
 * second cache-write rate in the catalog and in `piTokenCostUsd` first.
 *
 * The other two override Pi record fields: `allowedFallbackModels` would let the
 * vendor answer from a model billed at another rate, and `cacheControlFormat`
 * makes a gateway (OpenRouter) bill cache writes. Only the record's value is
 * dropped: Pi still detects the format from OpenRouter's `anthropic/` ids, and
 * those writes are priced at the model's `cacheWrite` rate.
 *
 * Coverage is pinned by `apps/api/test/unit/model-compat-coverage.test.ts`,
 * which enumerates the model builders and fails on a new one that omits this.
 */
export const PLATFORM_MODEL_COMPAT = {
  supportsLongCacheRetention: false,
  allowedFallbackModels: [],
  cacheControlFormat: undefined,
} as const;

/**
 * The all-zero `ModelCost` record — the ONE spelling of
 * `{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }`.
 *
 * The Pi SDK types `Model.cost` and `Usage.cost` as required, so a model the
 * runner does not price, and a usage record it writes itself, still carry the
 * shape (`buildPiModel` in `pi-model.ts`, the failed turn of
 * `model-requests.ts`). Nothing bills off these zeros: the runner's `unpriced`
 * flag and the row's `pricing_status='unpriced'` are what stop a 0 escaping as
 * a real price, and the platform prices the ledger row server-side.
 *
 * The invariant: **a zero here is never a price**. Any site that wants zeros
 * because the model really is free must say so with a real `ModelCost`, not
 * by spreading this.
 *
 * Lives beside {@link PLATFORM_MODEL_COMPAT} for the same reason that constant
 * does — every model-record construction site in the tree already imports this
 * module, and a rule that has to be remembered at each new site is a
 * convention, not a rule.
 *
 * Spread it rather than assigning it, so the `Usage.cost` shape (which adds a
 * `total` roll-up) can extend it without re-forking the four rates:
 *
 * ```ts
 * cost: { ...ZERO_MODEL_COST, total: 0 }
 * ```
 */
export const ZERO_MODEL_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
} as const;
