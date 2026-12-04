// SPDX-License-Identifier: Apache-2.0

import {
  enabledSocialProviders,
  type SocialProvider,
  type InstanceSocialProviderId,
} from "./social-providers";

export type ReauthMethod =
  { kind: "social"; provider: InstanceSocialProviderId } | { kind: "password" };

/**
 * Which re-authentication methods to offer for a step-up re-login. Password
 * (`credential`) comes first: no redirect, retry inline. Social needs the provider
 * linked AND its feature flag on. No accounts → `[]` (the modal shows its generic fallback).
 */
export function availableReauthMethods(
  accounts: Array<{ providerId: string }> | undefined,
  features: Record<SocialProvider["feature"], boolean>,
): ReauthMethod[] {
  if (!accounts || accounts.length === 0) return [];

  const linked = new Set(accounts.map((a) => a.providerId));
  const methods: ReauthMethod[] = [];

  if (linked.has("credential")) {
    methods.push({ kind: "password" });
  }
  for (const provider of enabledSocialProviders(features)) {
    if (linked.has(provider.id)) methods.push({ kind: "social", provider: provider.id });
  }

  return methods;
}
