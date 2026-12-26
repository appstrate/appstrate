// SPDX-License-Identifier: Apache-2.0

/**
 * Unit test for `buildAppConfig()` — the closed-mode flags (issue #228)
 * reach the SPA as booleans, and the variables that name who may get in
 * (`BOOTSTRAP_OWNER_EMAIL`, `PLATFORM_ADMIN_EMAILS`,
 * `ALLOWED_SIGNUP_DOMAINS`) stay server-side — guarded here so nobody
 * widens the projection later.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { _resetCacheForTesting } from "@appstrate/env";
import { buildAppConfig, isSmtpConfigured } from "../../../src/lib/app-config.ts";
import { _setSandboxBackendForTesting } from "../../../src/services/orchestrator/sandbox-backends.ts";

const KEYS = [
  "AUTH_BOOTSTRAP_OWNER_EMAIL",
  "AUTH_DISABLE_SIGNUP",
  "AUTH_DISABLE_ORG_CREATION",
  "AUTH_PLATFORM_ADMIN_EMAILS",
  "AUTH_ALLOWED_SIGNUP_DOMAINS",
] as const;

describe("buildAppConfig — closed-mode projection", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    _resetCacheForTesting();
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    _resetCacheForTesting();
  });

  it("reports open mode when no closed-mode variable is set", () => {
    const cfg = buildAppConfig();
    expect(cfg.features.signupDisabled).toBe(false);
  });

  it("names nobody who may get in: owner, platform admins and allowed domains stay server-side", () => {
    process.env.AUTH_BOOTSTRAP_OWNER_EMAIL = "admin@acme.com";
    process.env.AUTH_PLATFORM_ADMIN_EMAILS = "ops@example.org,security@example.org";
    process.env.AUTH_ALLOWED_SIGNUP_DOMAINS = "example.org";
    _resetCacheForTesting();
    const serialized = JSON.stringify(buildAppConfig());
    // The page is served to every visitor, signed in or not.
    expect(serialized).not.toContain("admin@acme.com");
    expect(serialized).not.toContain("acme.com");
    expect(serialized).not.toContain("example.org");
  });

  it("reflects closed-mode flags in features", () => {
    process.env.AUTH_DISABLE_SIGNUP = "true";
    _resetCacheForTesting();
    const cfg = buildAppConfig();
    expect(cfg.features.signupDisabled).toBe(true);
  });
});

/**
 * A social sign-in button reaches the SPA only when its provider's client id
 * AND secret are both set: one without the other would start a flow the
 * provider refuses.
 */
describe("buildAppConfig — social sign-in flags", () => {
  const SOCIAL_KEYS = [
    "GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET",
    "GITHUB_CLIENT_ID",
    "GITHUB_CLIENT_SECRET",
    "MICROSOFT_CLIENT_ID",
    "MICROSOFT_CLIENT_SECRET",
  ] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of SOCIAL_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    _resetCacheForTesting();
  });

  afterEach(() => {
    for (const k of SOCIAL_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    _resetCacheForTesting();
  });

  it("switches each provider on only when both of its variables are set", () => {
    process.env.GOOGLE_CLIENT_ID = "google-id";
    process.env.GOOGLE_CLIENT_SECRET = "google-secret";
    process.env.GITHUB_CLIENT_ID = "github-id";
    process.env.MICROSOFT_CLIENT_ID = "microsoft-id";
    process.env.MICROSOFT_CLIENT_SECRET = "microsoft-secret";
    _resetCacheForTesting();
    const { features } = buildAppConfig();
    expect(features.googleAuth).toBe(true);
    expect(features.githubAuth).toBe(false);
    expect(features.microsoftAuth).toBe(true);
  });

  it("switches every provider off when none is configured", () => {
    const { features } = buildAppConfig();
    expect([features.googleAuth, features.githubAuth, features.microsoftAuth]).toEqual([
      false,
      false,
      false,
    ]);
  });
});

/**
 * `trustedOrigins` is the SPA's post-login `?redirect=` allowlist. `APP_URL`'s
 * own origin is on it whether or not `TRUSTED_ORIGINS` is set — an absolute
 * redirect back to the platform itself must not be silently dropped.
 */
describe("buildAppConfig — trustedOrigins", () => {
  const ORIGIN_KEYS = ["APP_URL", "TRUSTED_ORIGINS"] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ORIGIN_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    _resetCacheForTesting();
  });

  afterEach(() => {
    for (const k of ORIGIN_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    _resetCacheForTesting();
  });

  it("holds APP_URL's origin when TRUSTED_ORIGINS is unset", () => {
    process.env.APP_URL = "https://app.example.com";
    _resetCacheForTesting();
    expect(buildAppConfig().trustedOrigins).toEqual(["https://app.example.com"]);
  });

  it("adds TRUSTED_ORIGINS after APP_URL's origin, without duplicating it", () => {
    process.env.APP_URL = "https://app.example.com/";
    process.env.TRUSTED_ORIGINS = "https://docs.example.com,https://app.example.com";
    _resetCacheForTesting();
    expect(buildAppConfig().trustedOrigins).toEqual([
      "https://app.example.com",
      "https://docs.example.com",
    ]);
  });
});

/**
 * `isSmtpConfigured()` is the one formula behind `features.smtp`, and — since
 * `ModuleInitContext.getSendMail` gates the module-facing mailer on it — the
 * one answer to "will a module's send reach a transport at all". A partial
 * SMTP configuration is NOT configured: nodemailer would accept it and fail
 * per message instead.
 */
describe("isSmtpConfigured", () => {
  const SMTP_KEYS = ["SMTP_HOST", "SMTP_USER", "SMTP_PASS", "SMTP_FROM"] as const;
  const saved: Record<string, string | undefined> = {};

  function setSmtp(values: Partial<Record<(typeof SMTP_KEYS)[number], string>>): void {
    for (const k of SMTP_KEYS) {
      const v = values[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    _resetCacheForTesting();
  }

  beforeEach(() => {
    for (const k of SMTP_KEYS) saved[k] = process.env[k];
    setSmtp({});
  });

  afterEach(() => {
    for (const k of SMTP_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    _resetCacheForTesting();
  });

  const FULL = {
    SMTP_HOST: "smtp.example.com",
    SMTP_USER: "mailer",
    SMTP_PASS: "secret",
    SMTP_FROM: "no-reply@example.com",
  } as const;

  it("is false when no SMTP variable is set", () => {
    expect(isSmtpConfigured()).toBe(false);
  });

  it("is true only when every SMTP variable is set", () => {
    setSmtp(FULL);
    expect(isSmtpConfigured()).toBe(true);
  });

  for (const missing of SMTP_KEYS) {
    it(`is false when ${missing} alone is missing`, () => {
      const partial: Record<string, string> = { ...FULL };
      delete partial[missing];
      setSmtp(partial);
      expect(isSmtpConfigured()).toBe(false);
    });
  }

  it("agrees with the features.smtp flag it backs", () => {
    setSmtp(FULL);
    expect(buildAppConfig().features.smtp).toBe(isSmtpConfigured());
    setSmtp({});
    expect(buildAppConfig().features.smtp).toBe(isSmtpConfigured());
  });
});

describe("buildAppConfig — localIntegrations", () => {
  const saved = process.env.SANDBOX_ADAPTER;

  function configure(adapter: string | undefined): void {
    if (adapter === undefined) delete process.env.SANDBOX_ADAPTER;
    else process.env.SANDBOX_ADAPTER = adapter;
    _resetCacheForTesting();
    _setSandboxBackendForTesting(undefined);
  }

  afterEach(() => configure(saved));

  it("is false on an instance without a sandbox backend", () => {
    configure(undefined);
    expect(buildAppConfig().features.localIntegrations).toBe(false);
  });

  it("is true on an instance with a sandbox backend", () => {
    configure("docker");
    expect(buildAppConfig().features.localIntegrations).toBe(true);
  });
});

describe("buildAppConfig — modelCompaction", () => {
  const saved = process.env.MODEL_COMPACTION_ENABLED;

  function configure(value: string | undefined): void {
    if (value === undefined) delete process.env.MODEL_COMPACTION_ENABLED;
    else process.env.MODEL_COMPACTION_ENABLED = value;
    _resetCacheForTesting();
  }

  afterEach(() => configure(saved));

  it("is true unless the operator turns it off", () => {
    configure(undefined);
    expect(buildAppConfig().features.modelCompaction).toBe(true);
    configure("false");
    expect(buildAppConfig().features.modelCompaction).toBe(false);
  });
});
