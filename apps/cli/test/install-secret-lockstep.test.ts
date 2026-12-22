// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generateEnvForTier, type RunBackendEnv, type Tier } from "../src/lib/install/secrets.ts";

/**
 * Distribution lockstep guard (issue #905).
 *
 * Two invariants, one per drift direction:
 *
 *  1. generated ⇒ delivered — the platform service takes the whole `.env`
 *     through `env_file`, and no `environment:` entry, which wins over it,
 *     replaces a key `generateEnvForTier` writes with a value of its own.
 *     CONNECT_SESSION_SECRET once reached no container on any installer
 *     deployment, and the hosted connect portal answered 503.
 *
 *  2. required ⇒ generated — every `${KEY:?}` loud-fail key a template
 *     demands is produced by the generator for that tier. Catches the
 *     inverse class: a template requiring a secret fresh installs never
 *     write, which would brick `docker compose up` out of the box.
 *
 * The templates are read from the repo checkout (same files `tier123.ts`
 * embeds via text imports), so this test runs against exactly what the
 * CLI ships.
 */

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

/** Compose template per Docker tier — mirror of `tier123.ts` TIER_COMPOSE. */
const TIER_TEMPLATES: Record<Exclude<Tier, 0>, string> = {
  1: "examples/self-hosting/docker-compose.tier1.yml",
  2: "examples/self-hosting/docker-compose.tier2.yml",
  3: "examples/self-hosting/docker-compose.tier3.yml",
};

/**
 * Non-tier templates operators consume directly (repo-root prod compose,
 * the documented manual self-hosting compose). Both describe a full
 * stack, so they are checked against the Tier 3 generator output.
 */
const FULL_STACK_TEMPLATES = ["docker-compose.yml", "examples/self-hosting/docker-compose.yml"];

/**
 * Every key the installer can write for a tier: the default Docker backend
 * with the closed-mode bootstrap keys, plus the Firecracker backend over a
 * plaintext TCP opt-in and over a socket.
 */
function allGeneratedKeys(tier: Tier): string[] {
  const bootstrap = {
    bootstrapToken: "t".repeat(32),
    bootstrapOwnerEmail: "owner@example.com",
    bootstrapOrgName: "Example",
  };
  const firecracker: RunBackendEnv[] = [
    {
      adapter: "firecracker",
      runnerUrl: "http://10.0.0.5:3100",
      runnerToken: "x".repeat(32),
      plaintextOptIn: true,
    },
    {
      adapter: "firecracker",
      runnerUrl: "unix:///run/appstrate-runner/runner.sock",
      runnerToken: "x".repeat(32),
    },
  ];
  const keys = new Set(Object.keys(generateEnvForTier(tier, undefined, {}, bootstrap)));
  for (const runBackend of firecracker) {
    for (const key of Object.keys(generateEnvForTier(tier, undefined, {}, bootstrap, runBackend))) {
      keys.add(key);
    }
  }
  return [...keys];
}

/**
 * `PORT` in `.env` is the host side of the `ports:` mapping; the container always listens on 3000.
 */
const FORCED_KEYS: ReadonlySet<string> = new Set(["PORT"]);

/**
 * The generated keys that do not reach the platform with their `.env` value: all of them when
 * the service takes no `env_file`, else those an `environment:` entry sets to something other
 * than an interpolation of the same key.
 */
function undeliveredKeys(template: string, keys: string[]): string[] {
  const { services } = Bun.YAML.parse(template) as {
    services: { appstrate: { env_file?: string[]; environment: string[] } };
  };
  const { env_file: envFile = [], environment } = services.appstrate;
  if (!envFile.includes(".env")) return keys;
  return keys.filter((key) => {
    const entry = environment.find((line) => line.startsWith(`${key}=`));
    return entry !== undefined && !entry.includes(`\${${key}`) && !FORCED_KEYS.has(key);
  });
}

function readTemplate(relPath: string): string {
  return readFileSync(join(REPO_ROOT, relPath), "utf8");
}

/** Keys a template marks as required via `${KEY:?...}` interpolation. */
function requiredComposeKeys(template: string): string[] {
  return [...template.matchAll(/\$\{([A-Z][A-Z0-9_]*):\?/g)].map((m) => m[1] as string);
}

describe("installer ↔ compose template secret lockstep (issue #905)", () => {
  // `generateEnvForTier` pins APPSTRATE_VERSION via `resolveDockerImageTag`,
  // which refuses to run from a dev CLI build without an explicit pin.
  let savedVersion: string | undefined;
  beforeAll(() => {
    savedVersion = process.env.APPSTRATE_VERSION;
    process.env.APPSTRATE_VERSION = "0.0.0-test";
  });
  afterAll(() => {
    if (savedVersion === undefined) delete process.env.APPSTRATE_VERSION;
    else process.env.APPSTRATE_VERSION = savedVersion;
  });

  for (const [tier, relPath] of Object.entries(TIER_TEMPLATES)) {
    it(`tier ${tier}: every generated .env key reaches the platform through ${relPath}`, () => {
      const template = readTemplate(relPath);
      const keys = allGeneratedKeys(Number(tier) as Tier);
      expect(undeliveredKeys(template, keys)).toEqual([]);

      // The check discriminates: a template without `env_file`, and one that pins a key.
      expect(undeliveredKeys(template.replace("- .env", "- other.env"), keys)).toEqual(keys);
      const pinned = template.replace("- PORT=3000", "- PORT=3000\n      - APP_URL=http://x");
      expect(undeliveredKeys(pinned, keys)).toEqual(["APP_URL"]);
    });

    it(`tier ${tier}: every \${KEY:?} required by ${relPath} is generated by the installer`, () => {
      const generatedKeys = new Set(Object.keys(generateEnvForTier(Number(tier) as Tier)));
      const unprovisioned = requiredComposeKeys(readTemplate(relPath)).filter(
        (key) => !generatedKeys.has(key),
      );
      expect(unprovisioned).toEqual([]);
    });
  }

  for (const relPath of FULL_STACK_TEMPLATES) {
    it(`${relPath}: every \${KEY:?} required key is generated by the installer (tier 3)`, () => {
      const generatedKeys = new Set(Object.keys(generateEnvForTier(3)));
      const unprovisioned = requiredComposeKeys(readTemplate(relPath)).filter(
        (key) => !generatedKeys.has(key),
      );
      expect(unprovisioned).toEqual([]);
    });
  }

  it("generates CONNECT_SESSION_SECRET on every tier (the #905 regression)", () => {
    for (const tier of [0, 1, 2, 3] as const) {
      const env = generateEnvForTier(tier);
      expect(env.CONNECT_SESSION_SECRET).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});
