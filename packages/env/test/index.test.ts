// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { getEnv, _resetCacheForTesting } from "../src/index.ts";

/** Every variable a test below mutates — `restore()` cleans only what is named here. */
const TRACKED = [
  "BETTER_AUTH_SECRET",
  "BETTER_AUTH_SECRETS",
  "CONNECTION_ENCRYPTION_KEY",
  "UPLOAD_SIGNING_SECRET",
  "CONNECT_SESSION_SECRET",
  "RUN_TOKEN_SECRET",
  "APP_URL",
  "NODE_ENV",
  "AUTH_DISABLE_SIGNUP",
  "AUTH_DISABLE_ORG_CREATION",
  "TRUST_PROXY",
  "USERCONTENT_URL",
  "SIDECAR_IMAGE",
  "RUNNER_IMAGE_PI",
  "APP_VERSION",
  "FILE_MAX_BYTES",
  "FILE_RETENTION_DAYS",
  "CONNECTION_CALLS_RETENTION_DAYS",
  "RUN_MAX_FILES",
  "WORKSPACE_MAX_FILES_BYTES",
  "EGRESS_ALLOW_INTERNAL_HOSTS",
  "PROXY_URL",
  "MODULES",
  "SANDBOX_ADAPTER",
  "MODEL_RETRY_ENABLED",
  "MODEL_COMPACTION_ENABLED",
  "TOOL_RESULT_BYTE_LIMIT",
  "AFPS_SIGNATURE_POLICY",
  "MODEL_CATALOG_URL",
  "TRUSTED_ORIGINS",
  "MICROSOFT_TENANT_ID",
  "MIGRATIONS_ON_BOOT",
  "DATABASE_URL",
] as const;

type Snap = Record<(typeof TRACKED)[number], string | undefined>;

function snap(): Snap {
  return Object.fromEntries(TRACKED.map((k) => [k, process.env[k]])) as Snap;
}

function restore(s: Snap): void {
  for (const k of TRACKED) {
    if (s[k] === undefined) delete process.env[k];
    else process.env[k] = s[k];
  }
}

function setBaseEnv(): void {
  process.env.BETTER_AUTH_SECRET = "x".repeat(32);
  process.env.UPLOAD_SIGNING_SECRET = "y".repeat(32);
  process.env.RUN_TOKEN_SECRET = "z".repeat(32);
  process.env.CONNECT_SESSION_SECRET = "w".repeat(32);
  process.env.CONNECTION_ENCRYPTION_KEY = Buffer.alloc(32, 1).toString("base64");
  process.env.NODE_ENV = "test";
  delete process.env.APP_URL;
  delete process.env.BETTER_AUTH_SECRETS;
  delete process.env.USERCONTENT_URL;
  delete process.env.SIDECAR_IMAGE;
  delete process.env.RUNNER_IMAGE_PI;
  delete process.env.APP_VERSION;
}

/** The variable names `getEnv()` reports issues on, in order; `[]` when it does not throw. */
function issuePaths(): string[] {
  try {
    getEnv();
  } catch (err) {
    return [...String((err as Error).message).matchAll(/^\s*- ([A-Z_]+):/gm)].map(
      (m) => m[1] as string,
    );
  }
  return [];
}

describe("BETTER_AUTH_SECRETS keyring (Better Auth's `<version>:<secret>` CSV)", () => {
  let s: Snap;

  beforeEach(() => {
    s = snap();
    setBaseEnv();
    _resetCacheForTesting();
  });

  afterEach(() => {
    restore(s);
    _resetCacheForTesting();
  });

  it("is undefined when unset", () => {
    expect(getEnv().BETTER_AUTH_SECRETS).toBeUndefined();
  });

  it("is undefined when empty (compose `${VAR:-}` fallback)", () => {
    process.env.BETTER_AUTH_SECRETS = "";
    expect(getEnv().BETTER_AUTH_SECRETS).toBeUndefined();
  });

  it("parses a single entry", () => {
    process.env.BETTER_AUTH_SECRETS = "1:only-secret";
    expect(getEnv().BETTER_AUTH_SECRETS).toEqual([{ version: 1, value: "only-secret" }]);
  });

  it("parses several entries, preserving order (current first)", () => {
    process.env.BETTER_AUTH_SECRETS = "2:new-secret, 0:oldest-secret,1:old:with:colons";
    expect(getEnv().BETTER_AUTH_SECRETS).toEqual([
      { version: 2, value: "new-secret" },
      { version: 0, value: "oldest-secret" },
      { version: 1, value: "old:with:colons" },
    ]);
  });

  it("rejects a non-integer, negative or unsafe-integer version", () => {
    for (const raw of [
      "v1:secret",
      "-1:secret",
      "1.5:secret",
      ":secret",
      "99999999999999999999999:secret",
    ]) {
      process.env.BETTER_AUTH_SECRETS = raw;
      _resetCacheForTesting();
      expect(() => getEnv()).toThrow(/BETTER_AUTH_SECRETS entry #1 must be "<version>:<secret>"/);
    }
  });

  it("rejects an empty secret, naming the entry but not echoing secrets", () => {
    process.env.BETTER_AUTH_SECRETS = "2:new-secret,1: ";
    expect(() => getEnv()).toThrow(/BETTER_AUTH_SECRETS entry #2 must be/);
    expect(() => getEnv()).not.toThrow(/new-secret/);
  });

  it("rejects a duplicate version", () => {
    process.env.BETTER_AUTH_SECRETS = "1:a-secret,01:b-secret";
    expect(() => getEnv()).toThrow(/BETTER_AUTH_SECRETS has duplicate version 1/);
  });
});

describe("empty string is universally treated as unset (compose `${VAR:-}` pattern)", () => {
  let s: Snap;

  beforeEach(() => {
    s = snap();
    setBaseEnv();
    _resetCacheForTesting();
  });

  afterEach(() => {
    restore(s);
    _resetCacheForTesting();
  });

  it('NODE_ENV: empty string falls back to default `"development"`', () => {
    process.env.NODE_ENV = "";
    expect(getEnv().NODE_ENV).toBe("development");
  });

  // An empty value cannot switch the catalog read off: it is the default channel.
  it("MODEL_CATALOG_URL: empty string is the default channel, `off` is the switch", () => {
    process.env.MODEL_CATALOG_URL = "";
    expect(getEnv().MODEL_CATALOG_URL).toBe("https://get.appstrate.dev/model-catalog");
    _resetCacheForTesting();
    process.env.MODEL_CATALOG_URL = "off";
    expect(getEnv().MODEL_CATALOG_URL).toBe("off");
    _resetCacheForTesting();
    process.env.MODEL_CATALOG_URL = "ftp://example.test/catalog";
    expect(() => getEnv()).toThrow(/MODEL_CATALOG_URL/);
  });

  // The Microsoft sign-in audience is the operator's choice; any other word
  // fails boot instead of reaching Entra as a tenant name.
  it("MICROSOFT_TENANT_ID: organizations by default, common/consumers/GUID accepted", () => {
    delete process.env.MICROSOFT_TENANT_ID;
    expect(getEnv().MICROSOFT_TENANT_ID).toBe("organizations");
    for (const value of ["common", "consumers", "00000000-0000-4000-8000-0000000000aa"]) {
      _resetCacheForTesting();
      process.env.MICROSOFT_TENANT_ID = value;
      expect(getEnv().MICROSOFT_TENANT_ID).toBe(value);
    }
    _resetCacheForTesting();
    process.env.MICROSOFT_TENANT_ID = "contoso.onmicrosoft.com";
    expect(() => getEnv()).toThrow(/MICROSOFT_TENANT_ID/);
  });

  it("TRUSTED_ORIGINS: unset or empty trusts no extra origin", () => {
    delete process.env.TRUSTED_ORIGINS;
    expect(getEnv().TRUSTED_ORIGINS).toEqual([]);
    _resetCacheForTesting();
    process.env.TRUSTED_ORIGINS = "";
    expect(getEnv().TRUSTED_ORIGINS).toEqual([]);
    _resetCacheForTesting();
    process.env.TRUSTED_ORIGINS = " https://a.example , ,https://b.example";
    expect(getEnv().TRUSTED_ORIGINS).toEqual(["https://a.example", "https://b.example"]);
  });
});

describe("signing-secret keyrings (comma-separated, per-key validation)", () => {
  let s: Snap;

  beforeEach(() => {
    s = snap();
    setBaseEnv();
    _resetCacheForTesting();
  });

  afterEach(() => {
    restore(s);
    _resetCacheForTesting();
  });

  it("UPLOAD_SIGNING_SECRET: single ≥16-char key passes (keyring of one)", () => {
    process.env.UPLOAD_SIGNING_SECRET = "a".repeat(16);
    expect(getEnv().UPLOAD_SIGNING_SECRET).toBe("a".repeat(16));
  });

  it("UPLOAD_SIGNING_SECRET: multiple ≥16-char keys pass", () => {
    process.env.UPLOAD_SIGNING_SECRET = `${"a".repeat(16)},${"b".repeat(20)}`;
    expect(getEnv().UPLOAD_SIGNING_SECRET).toBe(`${"a".repeat(16)},${"b".repeat(20)}`);
  });

  it("UPLOAD_SIGNING_SECRET: rejects a keyring containing a <16-char key", () => {
    process.env.UPLOAD_SIGNING_SECRET = `${"a".repeat(16)},short`;
    expect(() => getEnv()).toThrow(/UPLOAD_SIGNING_SECRET/);
  });

  it("UPLOAD_SIGNING_SECRET: rejects an empty segment (trailing comma)", () => {
    process.env.UPLOAD_SIGNING_SECRET = `${"a".repeat(16)},`;
    expect(() => getEnv()).toThrow(/UPLOAD_SIGNING_SECRET/);
  });

  it("CONNECT_SESSION_SECRET: required — unset fails boot (issue #905)", () => {
    delete process.env.CONNECT_SESSION_SECRET;
    expect(() => getEnv()).toThrow(/CONNECT_SESSION_SECRET/);
  });

  it("CONNECT_SESSION_SECRET: multiple ≥16-char keys pass (keyring rotation)", () => {
    process.env.CONNECT_SESSION_SECRET = `${"a".repeat(16)},${"b".repeat(20)}`;
    expect(getEnv().CONNECT_SESSION_SECRET).toBe(`${"a".repeat(16)},${"b".repeat(20)}`);
  });

  it("CONNECT_SESSION_SECRET: rejects a keyring containing a <16-char key", () => {
    process.env.CONNECT_SESSION_SECRET = `${"a".repeat(16)},short`;
    expect(() => getEnv()).toThrow(/CONNECT_SESSION_SECRET/);
  });

  it("RUN_TOKEN_SECRET: comma-separated ≥16-char keys pass", () => {
    process.env.RUN_TOKEN_SECRET = `${"a".repeat(16)},${"b".repeat(20)}`;
    expect(getEnv().RUN_TOKEN_SECRET).toBe(`${"a".repeat(16)},${"b".repeat(20)}`);
  });

  it("RUN_TOKEN_SECRET: rejects an empty segment", () => {
    process.env.RUN_TOKEN_SECRET = `${"a".repeat(16)},,${"b".repeat(16)}`;
    expect(() => getEnv()).toThrow(/RUN_TOKEN_SECRET/);
  });

  it("RUN_TOKEN_SECRET: rejects a keyring containing a <16-char key", () => {
    process.env.RUN_TOKEN_SECRET = `${"a".repeat(16)},short`;
    expect(() => getEnv()).toThrow(/RUN_TOKEN_SECRET/);
  });

  it("RUN_TOKEN_SECRET: unset is rejected (required)", () => {
    delete process.env.RUN_TOKEN_SECRET;
    expect(() => getEnv()).toThrow(/RUN_TOKEN_SECRET/);
  });
});

describe("boolean env vars accept empty string (compose `${VAR:-}` pattern)", () => {
  let s: Snap;

  beforeEach(() => {
    s = snap();
    setBaseEnv();
    _resetCacheForTesting();
  });

  afterEach(() => {
    restore(s);
    _resetCacheForTesting();
  });

  it("AUTH_DISABLE_SIGNUP: empty string falls back to default `false`", () => {
    process.env.AUTH_DISABLE_SIGNUP = "";
    expect(getEnv().AUTH_DISABLE_SIGNUP).toBe(false);
  });

  it("AUTH_DISABLE_SIGNUP: unset falls back to default `false`", () => {
    delete process.env.AUTH_DISABLE_SIGNUP;
    expect(getEnv().AUTH_DISABLE_SIGNUP).toBe(false);
  });

  it('AUTH_DISABLE_SIGNUP: `"true"` parses to true', () => {
    process.env.AUTH_DISABLE_SIGNUP = "true";
    expect(getEnv().AUTH_DISABLE_SIGNUP).toBe(true);
  });

  it('AUTH_DISABLE_SIGNUP: `"false"` parses to false', () => {
    process.env.AUTH_DISABLE_SIGNUP = "false";
    expect(getEnv().AUTH_DISABLE_SIGNUP).toBe(false);
  });

  it("AUTH_DISABLE_SIGNUP: invalid value fails fast with a clear error", () => {
    process.env.AUTH_DISABLE_SIGNUP = "yes";
    expect(() => getEnv()).toThrow(/AUTH_DISABLE_SIGNUP/);
  });

  it("AUTH_DISABLE_ORG_CREATION: empty string falls back to default `false`", () => {
    process.env.AUTH_DISABLE_ORG_CREATION = "";
    expect(getEnv().AUTH_DISABLE_ORG_CREATION).toBe(false);
  });

  it('AUTH_DISABLE_ORG_CREATION: `"true"` parses to true', () => {
    process.env.AUTH_DISABLE_ORG_CREATION = "true";
    expect(getEnv().AUTH_DISABLE_ORG_CREATION).toBe(true);
  });

  it('TRUST_PROXY: empty string falls back to default `"false"`', () => {
    process.env.TRUST_PROXY = "";
    expect(getEnv().TRUST_PROXY).toBe("false");
  });

  it("TRUST_PROXY: integer string passes through", () => {
    process.env.TRUST_PROXY = "2";
    expect(getEnv().TRUST_PROXY).toBe("2");
  });

  it("TRUST_PROXY: invalid value fails fast", () => {
    process.env.TRUST_PROXY = "maybe";
    expect(() => getEnv()).toThrow(/TRUST_PROXY/);
  });
});

describe("APP_URL is the canonical public origin", () => {
  let s: Snap;

  beforeEach(() => {
    s = snap();
    setBaseEnv();
    _resetCacheForTesting();
  });

  afterEach(() => {
    restore(s);
    _resetCacheForTesting();
  });

  it("normalizes an absolute HTTP(S) URL to its origin", () => {
    process.env.APP_URL = "https://APP.Example.COM:443/";
    expect(getEnv().APP_URL).toBe("https://app.example.com");
  });

  it("rejects a deployment subpath", () => {
    process.env.APP_URL = "https://app.example.com/app";
    expect(() => getEnv()).toThrow(/APP_URL: must be an origin only/);
  });

  it("rejects a malformed absolute URL with an actionable env error", () => {
    process.env.APP_URL = "app.example.com";
    expect(() => getEnv()).toThrow(/APP_URL: must be an absolute URL/);
  });

  it("rejects a non-HTTP(S) scheme", () => {
    process.env.APP_URL = "ftp://app.example.com";
    expect(() => getEnv()).toThrow(/APP_URL: only http: and https: are supported/);
  });

  it("rejects embedded credentials", () => {
    process.env.APP_URL = "https://operator:secret@app.example.com";
    expect(() => getEnv()).toThrow(/APP_URL: credentials are not supported/);
  });

  it("rejects a query string", () => {
    process.env.APP_URL = "https://app.example.com?tenant=one";
    expect(() => getEnv()).toThrow(/APP_URL: must be an origin only/);
  });
});

// Behind a reverse proxy, `TRUST_PROXY=false` makes every caller resolve to
// the proxy's own address, so per-IP limits and audit records address the
// whole instance as one client. Production plus an `APP_URL` that is not
// plain-http loopback IS behind a proxy — the platform terminates no TLS.
describe("TRUST_PROXY must name a hop count behind a production proxy", () => {
  let s: Snap;

  beforeEach(() => {
    s = snap();
    setBaseEnv();
    _resetCacheForTesting();
  });

  afterEach(() => {
    restore(s);
    _resetCacheForTesting();
  });

  it("rejects TRUST_PROXY=false in production behind a proxy", () => {
    process.env.NODE_ENV = "production";
    process.env.APP_URL = "https://app.example.com";
    process.env.TRUST_PROXY = "false";
    expect(() => getEnv()).toThrow(
      /TRUST_PROXY must name the reverse-proxy hop count in production/,
    );
  });

  it("rejects the default (unset) the same way — `false` is the default", () => {
    process.env.NODE_ENV = "production";
    process.env.APP_URL = "https://app.example.com";
    delete process.env.TRUST_PROXY;
    expect(() => getEnv()).toThrow(
      /TRUST_PROXY must name the reverse-proxy hop count in production/,
    );
  });

  it("rejects the `0` spelling — client-ip.ts reads it as zero trusted hops", () => {
    process.env.NODE_ENV = "production";
    process.env.APP_URL = "https://app.example.com";
    process.env.TRUST_PROXY = "0";
    expect(() => getEnv()).toThrow(
      /TRUST_PROXY must name the reverse-proxy hop count in production/,
    );
  });

  it("accepts a hop count in production", () => {
    process.env.NODE_ENV = "production";
    process.env.APP_URL = "https://app.example.com";
    process.env.TRUST_PROXY = "1";
    expect(getEnv().TRUST_PROXY).toBe("1");
  });

  it('accepts `"true"` in production (one hop)', () => {
    process.env.NODE_ENV = "production";
    process.env.APP_URL = "https://app.example.com";
    process.env.TRUST_PROXY = "true";
    expect(getEnv().TRUST_PROXY).toBe("true");
  });

  it("accepts TRUST_PROXY=false outside production", () => {
    process.env.NODE_ENV = "development";
    process.env.APP_URL = "https://app.example.com";
    process.env.TRUST_PROXY = "false";
    expect(getEnv().TRUST_PROXY).toBe("false");
  });

  // The layout the CLI's local Tier 1/2/3 install and
  // `scripts/health-container-e2e.sh` boot: the production image on plain-http
  // loopback with nothing in front of it.
  it("accepts TRUST_PROXY=false in production on a plain-http loopback APP_URL", () => {
    process.env.NODE_ENV = "production";
    process.env.APP_URL = "http://127.0.0.1:3317";
    process.env.TRUST_PROXY = "false";
    expect(getEnv().TRUST_PROXY).toBe("false");
  });

  // `https://localhost` still means a proxy terminated TLS in front.
  it("rejects TRUST_PROXY=false in production on an https loopback APP_URL", () => {
    process.env.NODE_ENV = "production";
    process.env.APP_URL = "https://localhost:3000";
    process.env.TRUST_PROXY = "false";
    expect(() => getEnv()).toThrow(
      /TRUST_PROXY must name the reverse-proxy hop count in production/,
    );
  });
});

// USERCONTENT_URL is the origin agent-authored HTML previews are served from.
// Its presence grants no extra execution context — `mayServeActiveHtml` serves
// active HTML only for a proven iframe load, in every mode. What a value
// sharing APP_URL's host costs is NOT a stripped response header (the SPA
// iframe's own `sandbox` attribute survives that, so the document stays
// opaque-origin): it is a UA that ignores sandboxing entirely, a future
// app-origin page that frames the preview WITHOUT the attribute (which
// `frame-ancestors` permits, leaving the response header as the only control),
// and the storage/cookie/process partition itself. The floor is host
// inequality — stricter than origin inequality (cookies are host-scoped, so
// another port/scheme is not separation), and boot must fail rather than
// silently degrade.
describe("USERCONTENT_URL must be a genuinely separate preview origin", () => {
  let s: Snap;

  beforeEach(() => {
    s = snap();
    setBaseEnv();
    _resetCacheForTesting();
  });

  afterEach(() => {
    restore(s);
    _resetCacheForTesting();
  });

  it("unset is valid (same-origin preview mode — the OSS default)", () => {
    delete process.env.USERCONTENT_URL;
    expect(getEnv().USERCONTENT_URL).toBeUndefined();
  });

  it("empty string is treated as unset (compose `${VAR:-}` pattern)", () => {
    process.env.USERCONTENT_URL = "";
    expect(getEnv().USERCONTENT_URL).toBeUndefined();
  });

  it("a distinct host passes through verbatim", () => {
    process.env.APP_URL = "https://app.example.com";
    process.env.USERCONTENT_URL = "https://usercontent.example.net";
    expect(getEnv().USERCONTENT_URL).toBe("https://usercontent.example.net");
  });

  it("a sibling subdomain of APP_URL is accepted (host differs — the documented floor)", () => {
    process.env.APP_URL = "https://app.example.com";
    process.env.USERCONTENT_URL = "https://usercontent.example.com";
    expect(getEnv().USERCONTENT_URL).toBe("https://usercontent.example.com");
  });

  it("rejects a value identical to APP_URL (the copy-paste foot-gun)", () => {
    process.env.APP_URL = "https://app.example.com";
    process.env.USERCONTENT_URL = "https://app.example.com";
    expect(() => getEnv()).toThrow(/USERCONTENT_URL must be a DIFFERENT host than APP_URL/);
  });

  it("rejects a value differing from APP_URL only by a trailing slash", () => {
    process.env.APP_URL = "https://app.example.com";
    process.env.USERCONTENT_URL = "https://app.example.com/";
    expect(() => getEnv()).toThrow(/USERCONTENT_URL must be a DIFFERENT host than APP_URL/);
  });

  it("rejects a value differing from APP_URL only by an explicit default port", () => {
    process.env.APP_URL = "https://app.example.com";
    process.env.USERCONTENT_URL = "https://app.example.com:443";
    expect(() => getEnv()).toThrow(/USERCONTENT_URL must be a DIFFERENT host than APP_URL/);
  });

  it("rejects the same host on a different port (different origin, SAME cookie jar)", () => {
    process.env.APP_URL = "https://app.example.com";
    process.env.USERCONTENT_URL = "https://app.example.com:8443";
    expect(() => getEnv()).toThrow(/USERCONTENT_URL must be a DIFFERENT host than APP_URL/);
  });

  it("rejects the same host on a different scheme", () => {
    process.env.APP_URL = "https://app.example.com";
    process.env.USERCONTENT_URL = "http://app.example.com";
    expect(() => getEnv()).toThrow(/USERCONTENT_URL must be a DIFFERENT host than APP_URL/);
  });

  it("host comparison is case-insensitive (URL parsing lowercases the host)", () => {
    process.env.APP_URL = "https://app.example.com";
    process.env.USERCONTENT_URL = "https://APP.Example.COM";
    expect(() => getEnv()).toThrow(/USERCONTENT_URL must be a DIFFERENT host than APP_URL/);
  });

  it("rejects a value matching APP_URL's default `http://localhost:3000`", () => {
    delete process.env.APP_URL;
    process.env.USERCONTENT_URL = "http://localhost:3000";
    expect(() => getEnv()).toThrow(/USERCONTENT_URL must be a DIFFERENT host than APP_URL/);
  });

  it("rejects a non-URL string (bare hostname, no scheme)", () => {
    process.env.USERCONTENT_URL = "usercontent.example.com";
    expect(() => getEnv()).toThrow(/USERCONTENT_URL/);
  });

  it("rejects a non-URL string (free text)", () => {
    process.env.USERCONTENT_URL = "not a url";
    expect(() => getEnv()).toThrow(/USERCONTENT_URL/);
  });

  it("requires https:// when NODE_ENV=production (same rule APP_URL carries)", () => {
    process.env.NODE_ENV = "production";
    process.env.APP_URL = "https://app.example.com";
    process.env.TRUST_PROXY = "1";
    process.env.USERCONTENT_URL = "http://usercontent.example.com";
    expect(() => getEnv()).toThrow(/USERCONTENT_URL must use https:\/\/ when NODE_ENV=production/);
  });

  it("accepts https:// in production", () => {
    process.env.NODE_ENV = "production";
    process.env.APP_URL = "https://app.example.com";
    process.env.TRUST_PROXY = "1";
    process.env.USERCONTENT_URL = "https://usercontent.example.com";
    expect(getEnv().USERCONTENT_URL).toBe("https://usercontent.example.com");
  });

  it("exempts http://localhost in production (TLS-terminating local proxy)", () => {
    process.env.NODE_ENV = "production";
    process.env.APP_URL = "http://127.0.0.1:3000";
    process.env.USERCONTENT_URL = "http://localhost:3000";
    expect(getEnv().USERCONTENT_URL).toBe("http://localhost:3000");
  });
});

// The full case table for the rule itself lives on the pure function, in
// `packages/core/test/image-ref.test.ts`. What is left here is the wiring: that
// the schema calls it at all, and that it feeds it APP_VERSION — the value the
// trio rule added, and the only way a *matched pair* can now abort boot.
//
// Plus the trios the repo itself boots. Those belong here and not only on the
// pure function, because "does this configuration start the platform?" is a
// question about `getEnv()`, and the two configurations below — the
// health-container e2e job and the alias tag families `release.yml` publishes —
// were both aborting boot while every case on the pure function passed.
describe("APP_VERSION / SIDECAR_IMAGE / RUNNER_IMAGE_PI are a version contract", () => {
  let s: Snap;

  beforeEach(() => {
    s = snap();
    setBaseEnv();
    _resetCacheForTesting();
  });

  afterEach(() => {
    restore(s);
    _resetCacheForTesting();
  });

  it("all three unset is valid — the defaults are the matching dev triple", () => {
    expect(getEnv().SIDECAR_IMAGE).toBe("appstrate-sidecar:latest");
    expect(getEnv().RUNNER_IMAGE_PI).toBe("appstrate-mcp-runner-pi:latest");
  });

  it("aborts boot when the runtime pair is one release behind the platform", () => {
    process.env.APP_VERSION = "v1.0.0-beta.52";
    process.env.SIDECAR_IMAGE = "ghcr.io/appstrate/appstrate-sidecar:1.0.0-beta.51";
    process.env.RUNNER_IMAGE_PI = "ghcr.io/appstrate/appstrate-mcp-runner-pi:1.0.0-beta.51";
    expect(() => getEnv()).toThrow(/platform build 1\.0\.0-beta\.52.*Out of step: the platform/s);
  });

  it("aborts boot when the runner alone is behind, and anchors the issue on it", () => {
    process.env.APP_VERSION = "v1.0.0-beta.52";
    process.env.SIDECAR_IMAGE = "ghcr.io/appstrate/appstrate-sidecar:1.0.0-beta.52";
    process.env.RUNNER_IMAGE_PI = "ghcr.io/appstrate/appstrate-mcp-runner-pi:1.0.0-beta.40";
    expect(issuePaths()).toEqual(["RUNNER_IMAGE_PI"]);
  });

  it("anchors the platform-outlier issue on a variable the operator can set", () => {
    // In this trio the two images agree with each other and disagree with the
    // platform, so BOTH images have to move; `APP_VERSION` is baked into the
    // image and cannot be set, so the issue names SIDECAR_IMAGE.
    process.env.APP_VERSION = "v1.0.0-beta.52";
    process.env.SIDECAR_IMAGE = "ghcr.io/appstrate/appstrate-sidecar:1.0.0-beta.51";
    process.env.RUNNER_IMAGE_PI = "ghcr.io/appstrate/appstrate-mcp-runner-pi:1.0.0-beta.51";
    expect(issuePaths()).toEqual(["SIDECAR_IMAGE"]);
  });

  it("boots the health-container e2e trio (APP_VERSION=health-container-e2e, images :local)", () => {
    // scripts/health-container-e2e.sh + test/setup/docker-compose.health-e2e.yml,
    // verbatim. This is a CI job: if it cannot get past getEnv(), the container
    // never reaches its own healthcheck.
    process.env.APP_VERSION = "health-container-e2e";
    process.env.SIDECAR_IMAGE = "appstrate-health-e2e:local";
    process.env.RUNNER_IMAGE_PI = "appstrate-health-e2e:local";
    expect(getEnv().RUNNER_IMAGE_PI).toBe("appstrate-health-e2e:local");
  });

  for (const tag of ["latest", "1.0", "sha-abc1234"]) {
    it(`boots a released platform against runtime images pinned to :${tag}`, () => {
      // `release.yml` publishes `{{version}}`, `{{major}}.{{minor}}`,
      // `sha-<sha>` and `latest` for the same image, and every shipped compose
      // file derives all three images from one ${APPSTRATE_VERSION}. The
      // platform's APP_VERSION is a git ref name and can only ever equal a
      // `{{version}}` tag, so these trios are coherent.
      process.env.APP_VERSION = "v1.0.0-beta.51";
      process.env.SIDECAR_IMAGE = `ghcr.io/appstrate/appstrate-sidecar:${tag}`;
      process.env.RUNNER_IMAGE_PI = `ghcr.io/appstrate/appstrate-mcp-runner-pi:${tag}`;
      expect(getEnv().SIDECAR_IMAGE).toBe(`ghcr.io/appstrate/appstrate-sidecar:${tag}`);
    });
  }

  it("still aborts boot when the two runtime refs sit in different tag families", () => {
    process.env.APP_VERSION = "v1.0.0-beta.51";
    process.env.SIDECAR_IMAGE = "ghcr.io/appstrate/appstrate-sidecar:1.0.0-beta.51";
    process.env.RUNNER_IMAGE_PI = "ghcr.io/appstrate/appstrate-mcp-runner-pi:latest";
    expect(() => getEnv()).toThrow(
      /RUNNER_IMAGE_PI tag latest.*Out of step: SIDECAR_IMAGE and RUNNER_IMAGE_PI, which disagree with each other/s,
    );
  });

  it("treats an empty runner value (a bare key in compose) as unset", () => {
    process.env.RUNNER_IMAGE_PI = "";
    expect(getEnv().RUNNER_IMAGE_PI).toBe("appstrate-mcp-runner-pi:latest");
  });
});

describe("SANDBOX_ADAPTER", () => {
  let s: Snap;

  beforeEach(() => {
    s = snap();
    setBaseEnv();
    delete process.env.SANDBOX_ADAPTER;
    _resetCacheForTesting();
  });

  afterEach(() => {
    restore(s);
    _resetCacheForTesting();
  });

  it("has no default: absent means no sandbox backend", () => {
    expect(getEnv().SANDBOX_ADAPTER).toBeUndefined();
  });

  it("reads an empty value (a bare key in compose) as absent", () => {
    process.env.SANDBOX_ADAPTER = "";
    expect(getEnv().SANDBOX_ADAPTER).toBeUndefined();
  });

  it("keeps any id verbatim: the registry, not the schema, knows the ids", () => {
    process.env.SANDBOX_ADAPTER = "firecracker";
    expect(getEnv().SANDBOX_ADAPTER).toBe("firecracker");
  });
});

describe("run-loop knobs and signature policy defaults", () => {
  let s: Snap;

  beforeEach(() => {
    s = snap();
    setBaseEnv();
    for (const k of [
      "MODEL_RETRY_ENABLED",
      "MODEL_COMPACTION_ENABLED",
      "TOOL_RESULT_BYTE_LIMIT",
      "AFPS_SIGNATURE_POLICY",
    ])
      delete process.env[k];
    _resetCacheForTesting();
  });

  afterEach(() => {
    restore(s);
    _resetCacheForTesting();
  });

  it("defaults: Pi loops on, no tool-result cap override, signature policy warn", () => {
    const env = getEnv();
    expect(env.MODEL_RETRY_ENABLED).toBe(true);
    expect(env.MODEL_COMPACTION_ENABLED).toBe(true);
    expect(env.TOOL_RESULT_BYTE_LIMIT).toBeUndefined();
    expect(env.AFPS_SIGNATURE_POLICY).toBe("warn");
  });

  it("parses the operator's values", () => {
    process.env.MODEL_RETRY_ENABLED = "false";
    process.env.TOOL_RESULT_BYTE_LIMIT = "16384";
    const env = getEnv();
    expect(env.MODEL_RETRY_ENABLED).toBe(false);
    expect(env.TOOL_RESULT_BYTE_LIMIT).toBe(16_384);
  });

  it("fails boot on an invalid TOOL_RESULT_BYTE_LIMIT", () => {
    process.env.TOOL_RESULT_BYTE_LIMIT = "12.5";
    expect(() => getEnv()).toThrow(/TOOL_RESULT_BYTE_LIMIT/);
  });
});

describe("CONNECTION_CALLS_RETENTION_DAYS", () => {
  let s: Snap;

  beforeEach(() => {
    s = snap();
    setBaseEnv();
    delete process.env.CONNECTION_CALLS_RETENTION_DAYS;
    _resetCacheForTesting();
  });

  afterEach(() => {
    restore(s);
    _resetCacheForTesting();
  });

  it("defaults to 90 days, a blank value included", () => {
    expect(getEnv().CONNECTION_CALLS_RETENTION_DAYS).toBe(90);
    process.env.CONNECTION_CALLS_RETENTION_DAYS = "";
    _resetCacheForTesting();
    expect(getEnv().CONNECTION_CALLS_RETENTION_DAYS).toBe(90);
  });

  it("takes the operator's window", () => {
    process.env.CONNECTION_CALLS_RETENTION_DAYS = "365";
    expect(getEnv().CONNECTION_CALLS_RETENTION_DAYS).toBe(365);
  });

  it.each(["0", "-1", "1.5", "3651"])("fails boot on %s", (value) => {
    process.env.CONNECTION_CALLS_RETENTION_DAYS = value;
    expect(() => getEnv()).toThrow(/CONNECTION_CALLS_RETENTION_DAYS/);
  });
});

describe("EGRESS_ALLOW_INTERNAL_HOSTS", () => {
  let s: Snap;

  beforeEach(() => {
    s = snap();
    setBaseEnv();
    _resetCacheForTesting();
  });

  afterEach(() => {
    restore(s);
    _resetCacheForTesting();
  });

  it("parses to a lowercased Set of hosts, skipping empty items", () => {
    process.env.EGRESS_ALLOW_INTERNAL_HOSTS = "Keycloak.internal, 10.0.0.5,";
    expect([...getEnv().EGRESS_ALLOW_INTERNAL_HOSTS]).toEqual(["keycloak.internal", "10.0.0.5"]);
  });

  it("is an empty Set when unset", () => {
    delete process.env.EGRESS_ALLOW_INTERNAL_HOSTS;
    expect(getEnv().EGRESS_ALLOW_INTERNAL_HOSTS.size).toBe(0);
  });

  it("fails boot naming every refused entry", () => {
    process.env.EGRESS_ALLOW_INTERNAL_HOSTS = "kc.internal:8443,https://x";
    expect(() => getEnv()).toThrow(/EGRESS_ALLOW_INTERNAL_HOSTS/);
    expect(() => getEnv()).toThrow(/"kc\.internal:8443" is not a bare hostname/);
    expect(() => getEnv()).toThrow(/"https:\/\/x" is not a bare hostname/);
  });
});

describe("PROXY_URL (the instance's upstream egress proxy)", () => {
  let s: Snap;

  beforeEach(() => {
    s = snap();
    setBaseEnv();
    _resetCacheForTesting();
  });

  afterEach(() => {
    restore(s);
    _resetCacheForTesting();
  });

  /** The boot error, which must never quote the value. */
  function bootError(): string {
    try {
      getEnv();
    } catch (err) {
      return (err as Error).message;
    }
    throw new Error("getEnv() accepted the value");
  }

  it.each([[undefined], [""], ["   "]])("%j is no proxy", (raw) => {
    if (raw === undefined) delete process.env.PROXY_URL;
    else process.env.PROXY_URL = raw;
    expect(getEnv().PROXY_URL).toBeUndefined();
  });

  it("keeps a valid http URL with percent-encoded credentials, trimmed", () => {
    process.env.PROXY_URL = " http://us%40er:p%3Ass@proxy.internal:3128 ";
    expect(getEnv().PROXY_URL).toBe("http://us%40er:p%3Ass@proxy.internal:3128");
  });

  it.each([
    ["https://alice:Sup3rS3cret@proxy.internal:443", "must use the http:// scheme"],
    ["socks5://alice:Sup3rS3cret@proxy.internal:1080", "must use the http:// scheme"],
    ["http://alice:Sup3rS3cret@proxy.internal:3128/path", "must not carry a path"],
    ["http://alice:Sup3rS3cret@proxy.internal:3128/?q=1", "must not carry a query"],
    ["alice:Sup3rS3cret@proxy.internal:3128", "must use the http:// scheme"],
  ])("fails boot on %s naming PROXY_URL and the reason, never the value", (raw, reason) => {
    process.env.PROXY_URL = raw;
    const message = bootError();
    expect(message).toContain(`PROXY_URL: ${reason}`);
    expect(message).not.toContain("Sup3rS3cret");
    expect(message).not.toContain("alice");
    expect(message).not.toContain("proxy.internal");
  });
});

describe("MIGRATIONS_ON_BOOT", () => {
  let s: Snap;

  beforeEach(() => {
    s = snap();
    setBaseEnv();
    delete process.env.MIGRATIONS_ON_BOOT;
    delete process.env.DATABASE_URL;
    _resetCacheForTesting();
  });

  afterEach(() => {
    restore(s);
    _resetCacheForTesting();
  });

  it("defaults to apply", () => {
    expect(getEnv().MIGRATIONS_ON_BOOT).toBe("apply");
  });

  it("accepts verify with a DATABASE_URL", () => {
    process.env.MIGRATIONS_ON_BOOT = "verify";
    process.env.DATABASE_URL = "postgresql://u:p@localhost:5432/db";
    expect(getEnv().MIGRATIONS_ON_BOOT).toBe("verify");
  });

  it("refuses verify without a DATABASE_URL (embedded PGlite)", () => {
    process.env.MIGRATIONS_ON_BOOT = "verify";
    expect(() => getEnv()).toThrow(/MIGRATIONS_ON_BOOT=verify requires DATABASE_URL/);
  });

  it("refuses an unknown value", () => {
    process.env.MIGRATIONS_ON_BOOT = "skip";
    expect(() => getEnv()).toThrow(/MIGRATIONS_ON_BOOT/);
  });
});
