// SPDX-License-Identifier: Apache-2.0

import { envSocialProviders, getEnv } from "@appstrate/env";
import { applyModuleFeatures } from "./modules/module-loader.ts";
import { isBootstrapTokenPending } from "./bootstrap-token.ts";
import { getVersionInfo } from "./version.ts";
import { getSandboxBackend } from "../services/orchestrator/sandbox-backends.ts";
import type { AppConfig } from "@appstrate/shared-types";

/**
 * Is outbound mail configured at all?
 *
 * The single formula behind the `smtp` feature flag, exported because the
 * module-facing mailer (`ModuleInitContext.getSendMail`) applies the same gate
 * the platform applies to its own mail. Reads `getEnv()` on each call rather
 * than `getAppConfig()`, so it answers before `initAppConfig()` has run —
 * modules are loaded first, and one of them may send during `init()`.
 */
export function isSmtpConfigured(): boolean {
  const env = getEnv();
  return !!(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS && env.SMTP_FROM);
}

// Platform config — computed once at boot, injected into SPA HTML.
// Base config uses OSS defaults. Modules contribute feature flags at boot.
//
// `getEnv()` is called lazily here rather than captured at module load so
// tests can swap env vars + `_resetCacheForTesting()` and re-invoke
// `buildAppConfig()` deterministically. Production hits the cached
// `getEnv()` after first call, so there's no measurable cost.
export function buildAppConfig(): AppConfig {
  const env = getEnv();
  const social = envSocialProviders(env);
  const legalTerms = env.LEGAL_TERMS_URL;
  const legalPrivacy = env.LEGAL_PRIVACY_URL;
  return {
    features: {
      // Core platform flags only — derived from env vars owned by core.
      // Module-owned flags (webhooks, oidc, …) are merged in by
      // `applyModuleFeatures()` after load.
      googleAuth: social.google,
      githubAuth: social.github,
      microsoftAuth: social.microsoft,
      smtp: isSmtpConfigured(),
      // Self-hosting closed mode — flag exposed so the SPA
      // can hide signup affordances when the platform is locked down (who
      // may create an org is per user: `can_create_org` on the profile). Who is named stays server-side.
      signupDisabled: env.AUTH_DISABLE_SIGNUP,
      // Surface ONLY the boolean — the token value stays server-side,
      // gated by timing-safe compare in /api/auth/bootstrap/redeem.
      bootstrapTokenPending: isBootstrapTokenPending(),
      // A local-source integration runs in the run's sandbox: only an instance with a
      // sandbox backend (`SANDBOX_ADAPTER`) can serve one.
      localIntegrations: getSandboxBackend() !== null,
      modelCompaction: env.MODEL_COMPACTION_ENABLED,
    },
    ...(legalTerms && legalPrivacy
      ? {
          legalUrls: {
            terms: legalTerms,
            privacy: legalPrivacy,
          },
        }
      : {}),
    // The SPA's post-login `?redirect=` allowlist, and the origins `mcpOriginGuard`
    // trusts: `APP_URL`'s own (already normalised to one by the env schema) plus
    // `TRUSTED_ORIGINS`.
    trustedOrigins: [...new Set([env.APP_URL, ...env.TRUSTED_ORIGINS])],
    version: getVersionInfo(),
  };
}

let _appConfig: AppConfig | null = null;

/** Initialize the app config. Must be called once during boot (after modules loaded). */
export async function initAppConfig(): Promise<void> {
  _appConfig = await applyModuleFeatures(buildAppConfig());
}

/** Returns the app config. Must be called after `initAppConfig()`. */
export function getAppConfig(): AppConfig {
  if (!_appConfig) {
    throw new Error("getAppConfig() called before initAppConfig() — check boot order");
  }
  return _appConfig;
}
