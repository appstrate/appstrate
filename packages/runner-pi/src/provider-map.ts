// SPDX-License-Identifier: Apache-2.0

/**
 * The Pi `MODEL_API` shape → Pi SDK {@link ModelRuntime} provider-key map.
 *
 * Kept in its own module — with NO Pi SDK import — so a consumer that only
 * resolves the key (the `appstrate` CLI, the platform's model resolver) pulls
 * it WITHOUT dragging `pi-runner.ts` and, through it, the heavy
 * `@earendil-works/pi-coding-agent` module. The package barrel re-exports it.
 */

import type { ModelApiShape } from "@appstrate/core/sidecar-types";

/**
 * `@earendil-works/pi-ai` build this package is pinned to; the model catalog is
 * built for it. Pinned against every manifest in the repo by
 * `test/pi-sdk-version.test.ts`.
 */
export const PI_SDK_VERSION = "1.10.0";

/**
 * Single source of truth for the api→provider translation: the CLI's local-run
 * resolver imports this const + {@link deriveProviderFromApi} rather than
 * keeping its own copy.
 */
export const PROVIDER_BY_API: Record<ModelApiShape, string> = {
  "anthropic-messages": "anthropic",
  "openai-completions": "openai",
  "openai-responses": "openai",
  "openai-codex-responses": "openai-codex",
  "mistral-conversations": "mistral",
  "google-generative-ai": "google",
};

/**
 * Convert a Pi `MODEL_API` string into the provider key the Pi SDK's
 * {@link ModelRuntime} uses to select its native provider and look up API keys.
 */
export function deriveProviderFromApi(api: string): string {
  const provider = (PROVIDER_BY_API as Record<string, string>)[api];
  if (!provider) throw new Error(`PiRunner: unknown model api "${api}"`);
  return provider;
}
