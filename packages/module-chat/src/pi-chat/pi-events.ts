// SPDX-License-Identifier: Apache-2.0

/**
 * The view of Pi's `Usage` the chat engine measures its context with, declared here so it carries
 * no eager Pi-SDK import: the `@earendil-works/pi-coding-agent` graph loads only inside the engine,
 * via `loadPiCodingAgentSdk()`. The conformance below is type-only, so it is erased.
 */

import type { PiSdkUsage } from "@appstrate/runner-pi";

/** Mirror of pi-ai `Usage`. */
export interface PiUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

/** Resolves to `true`, or to a diagnostic object that fails {@link Assert}. */
type Conforms<Vendor, Ours> = [Vendor] extends [Ours]
  ? true
  : { error: "Pi SDK shape no longer fits this module's view"; vendor: Vendor; ours: Ours };

type Assert<T extends true> = T;

// Pinned in both directions: a field the vendor adds may be a token bucket the context measure
// would silently drop.
type UsageConformance = Assert<Conforms<PiSdkUsage, PiUsage>> &
  Assert<Conforms<PiUsage, PiSdkUsage>>;

const _assertUsageConformance: UsageConformance = true;
void _assertUsageConformance;
