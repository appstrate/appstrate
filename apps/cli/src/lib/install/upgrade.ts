// SPDX-License-Identifier: Apache-2.0

/**
 * Upgrade + rollback primitives for `appstrate install`.
 *
 * Background: the first cut of the new CLI-driven install
 * unconditionally overwrote `.env` + `docker-compose.yml`. Re-running
 * `appstrate install` on an existing deployment therefore rotated
 * BETTER_AUTH_SECRET (which invalidates every logged-in session) and —
 * more dangerously — rotated CONNECTION_ENCRYPTION_KEY, which makes
 * every stored OAuth credential in the DB unreadable. The old
 * `install.sh` had `determine_install_mode` + `merge_env` +
 * `rollback_upgrade` to guard against this; this module brings that
 * behaviour back to the TypeScript implementation.
 *
 * Contract:
 *   1. `detectInstallMode` looks for `<dir>/.env` and
 *      `<dir>/docker-compose.yml`. Either → `"upgrade"`; neither →
 *      `"fresh"`. The `.env` content (if present) is parsed and
 *      returned so the caller can merge-preserve existing secrets.
 *   2. `envFileBody(dir, fresh)` edits the installed `.env` as text: a
 *      line the installer does not own stays byte for byte, so no value
 *      changes meaning on the way through. That is *critical*:
 *      re-generating secrets breaks sessions (BETTER_AUTH_SECRET) AND
 *      destroys in-flight data (CONNECTION_ENCRYPTION_KEY decrypts the
 *      `provider_credentials` table — rotate it and every stored OAuth
 *      token is bricked). New keys introduced by a tier upgrade (e.g.
 *      tier 1 → tier 3 adds MINIO_ROOT_PASSWORD) are appended.
 *   3. `backupFiles` + `restoreBackups` wrap an atomic-ish
 *      backup/restore around the write. On any downstream failure
 *      (docker compose up, healthcheck timeout, user Ctrl-C) the
 *      caller restores so the user is never left with a half-written
 *      config that won't boot with either the old OR the new stack.
 *
 * Non-goals: this module does NOT try to run `docker compose up`
 * against the restored config. The user's stack was already running
 * before we started; rolling back the files is enough to let them run
 * `docker compose up -d` themselves from `<dir>`. Attempting an
 * automatic restart would just add failure modes where we can't
 * usefully diagnose.
 */

import { stat, readFile, copyFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import writeFileAtomic from "write-file-atomic";
import { envLine, renderEnvFile, type EnvVars } from "./secrets.ts";
import { getErrorMessage } from "@appstrate/core/errors";

export type InstallMode = "fresh" | "upgrade";

export interface ExistingInstall {
  /** `<dir>/.env` exists on disk. */
  hasEnv: boolean;
  /** `<dir>/docker-compose.yml` exists on disk. */
  hasCompose: boolean;
  /** Parsed env vars from `<dir>/.env`; empty when `hasEnv` is false. */
  existingEnv: EnvVars;
}

interface InstallModeResult {
  mode: InstallMode;
  existing: ExistingInstall;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return false;
    // Re-throw EACCES and friends. A permission error here means we
    // can't reliably tell whether `<dir>/.env` already exists, and
    // silently treating "I can't read it" as "fresh install" would
    // cause `detectInstallMode` to return `"fresh"` → the upgrade
    // path is bypassed → `BETTER_AUTH_SECRET` and
    // `CONNECTION_ENCRYPTION_KEY` get rotated on top of a deployment
    // the user just happens to be running as a different uid. Better
    // to surface the EACCES so they can re-run with the right user.
    throw err;
  }
}

/**
 * Inspect `dir` to decide whether this invocation is a fresh install
 * or an upgrade. An upgrade is any dir that already contains an
 * Appstrate-looking artifact (`.env` or `docker-compose.yml`) —
 * partial states (only one of the two) also count as upgrades so we
 * don't silently obliterate a half-installed deployment.
 */
export async function detectInstallMode(dir: string): Promise<InstallModeResult> {
  const envPath = join(dir, ".env");
  const composePath = join(dir, "docker-compose.yml");
  const [hasEnv, hasCompose] = await Promise.all([fileExists(envPath), fileExists(composePath)]);

  // An `.env` that exists but can't be read throws: there is no text to
  // edit, and going on would replace every secret of the install.
  const existingEnv = hasEnv ? parseEnvFile(await readFile(envPath, "utf8")) : {};

  const mode: InstallMode = hasEnv || hasCompose ? "upgrade" : "fresh";
  return { mode, existing: { hasEnv, hasCompose, existingEnv } };
}

/**
 * Compose file names recognized when inferring an installed tier. The CLI
 * itself always writes `docker-compose.yml`, but users legitimately rename
 * to the other spellings Docker Compose looks up — ordered here by Docker's
 * own lookup precedence.
 */
const COMPOSE_FILENAMES = [
  "compose.yaml",
  "compose.yml",
  "docker-compose.yaml",
  "docker-compose.yml",
] as const;

/**
 * Extract the top-level service names from a compose file body without a
 * YAML dependency. Indentation-agnostic: finds the `services:` block, takes
 * the indent of its first child key as the service indent, and collects
 * every key at exactly that indent until the block ends. Tolerates user
 * reformatting (4-space indent), CRLF line endings, and comments — and does
 * NOT confuse deeper keys (environment values, `# minio: disabled` comments)
 * with service names.
 */
function parseComposeServiceKeys(text: string): Set<string> {
  const keys = new Set<string>();
  let inServices = false;
  let serviceIndent: number | null = null;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (/^services:\s*(#.*)?$/.test(line)) {
      inServices = true;
      serviceIndent = null;
      continue;
    }
    if (!inServices) continue;
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      // Next top-level block (volumes:, networks:, …) ends the services map.
      inServices = false;
      continue;
    }
    if (trimmed.startsWith("#")) continue;
    if (serviceIndent === null) serviceIndent = indent;
    if (indent !== serviceIndent) continue;
    const match = /^([A-Za-z0-9._-]+):\s*(#.*)?$/.exec(trimmed);
    if (match?.[1]) keys.add(match[1]);
  }
  return keys;
}

/**
 * Infer the tier of an existing install so upgrade re-runs inherit it.
 *
 * Docker tiers (1-3) are inferred from the compose file (any of the four
 * standard file names): the tier templates are distinguished by which
 * services they declare (Tier 3 bundles MinIO, Tier 2 adds Redis, Tier 1 is
 * PostgreSQL only), and user edits preserve those service keys.
 *
 * Tier 0 is inferred when there is NO compose file but a CLI-shaped `.env`
 * exists — one WITHOUT docker credentials: every docker-tier `.env` renders
 * `POSTGRES_PASSWORD` (`generateEnvForTier`), and a hand-rolled
 * external-Postgres deployment sets `DATABASE_URL`. Without this, a `--yes`
 * re-run on a Tier 0 dir would silently convert it to a Docker tier and hide
 * all PGlite data (users, orgs, runs).
 *
 * Returns `null` when nothing recognizable is found (hand-rolled deployment)
 * — the caller then keeps whatever tier was resolved normally.
 */
export async function inferInstalledTier(dir: string): Promise<0 | 1 | 2 | 3 | null> {
  let text: string | null = null;
  for (const name of COMPOSE_FILENAMES) {
    try {
      text = await readFile(join(dir, name), "utf8");
      break;
    } catch {
      // try the next spelling
    }
  }
  if (text !== null) {
    const services = parseComposeServiceKeys(text);
    if (services.has("minio")) return 3;
    if (services.has("redis")) return 2;
    if (services.has("postgres")) return 1;
    return null;
  }
  try {
    const env = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
    if (env.POSTGRES_PASSWORD === undefined && env.DATABASE_URL === undefined) return 0;
  } catch {
    // no readable .env either — nothing to infer
  }
  return null;
}

/** One `KEY=value` of an `.env` text, `text.slice(start, end)`: no `export`, no trailing comment. */
interface EnvStatement {
  key: string;
  /** `null` for a name alone, which Compose takes from the shell. */
  value: string | null;
  start: number;
  end: number;
}

const BLANK_OR_COMMENT = /(?:\s|#[^\n]*)*/y;
const EXPORT = /export\s+/y;
const KEY = /([\p{L}\p{N}_.[\]-]+)[^\S\n]*(?:([=:])[^\S\n]*|(?=\n|$))/uy;
const QUOTED = /'((?:\\[^]|[^'\\])*)'|"((?:\\[^]|[^"\\])*)"/y;
const LINE = /[^\n]*/y;

const DOUBLE_QUOTE_ESCAPES: Record<string, string> = {
  n: "\n",
  r: "\r",
  t: "\t",
  '"': '"',
  "\\": "\\",
};

/**
 * The statements of an `.env` text, read as Docker Compose reads it: it is the file's reader on
 * the Docker tiers. A quoted value may span lines, ` #` ends an unquoted one, `export` and `KEY:`
 * are accepted. A line Compose refuses is skipped: Compose names it better than we would.
 */
function envStatements(text: string): EnvStatement[] {
  const statements: EnvStatement[] = [];
  let pos = 0;
  const match = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = pos;
    const found = pattern.exec(text);
    if (found) pos = pattern.lastIndex;
    return found;
  };
  for (;;) {
    match(BLANK_OR_COMMENT);
    if (pos >= text.length) return statements;
    match(EXPORT);
    const start = pos;
    const name = match(KEY);
    if (!name) {
      match(LINE);
      continue;
    }
    const key = name[1]!;
    if (name[2] === undefined) {
      statements.push({ key, value: null, start, end: start + key.length });
      continue;
    }
    if (text[pos] === "'" || text[pos] === '"') {
      const quoted = match(QUOTED);
      if (!quoted) {
        match(LINE);
        continue;
      }
      const value =
        quoted[1]?.replace(/\\([^])/g, (pair, char) => (char === "'" ? "'" : pair)) ??
        quoted[2]!.replace(/\\([^])/g, (pair, char) => DOUBLE_QUOTE_ESCAPES[char] ?? pair);
      statements.push({ key, value, start, end: pos });
      continue;
    }
    const valueStart = pos;
    const value = match(LINE)![0].split(" #", 1)[0]!.trimEnd();
    statements.push({ key, value, start, end: valueStart + value.length });
  }
}

/**
 * The values of an `.env` text, for the decisions the CLI takes from them (port, URL, backend).
 * The last statement of a key wins, and a name alone has no value here. `$NAME` stays literal,
 * where Compose would replace it: never write a value read here back to the file.
 */
export function parseEnvFile(text: string): EnvVars {
  const out: EnvVars = {};
  for (const { key, value } of envStatements(text)) {
    if (value !== null) out[key] = value;
  }
  return out;
}

/**
 * `text` with the `remove` keys gone and the `set` keys holding their value: replaced in place
 * (the last statement, the one Compose reads) or appended. Every other byte stays.
 */
function editEnvText(text: string, set: EnvVars, remove: readonly string[]): string {
  const statements = envStatements(text);
  const edits: { start: number; end: number; body: string }[] = [];
  for (const { key, start, end } of statements) {
    if (!remove.includes(key)) continue;
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    const rest = /^[^\S\n]*(?:#[^\n]*)?(?:\n|$)/.exec(text.slice(end));
    const aloneOnItsLine = rest && /^\s*(?:export\s+)?$/.test(text.slice(lineStart, start));
    edits.push(
      aloneOnItsLine
        ? { start: lineStart, end: end + rest[0].length, body: "" }
        : { start, end, body: "" },
    );
  }
  const appended: string[] = [];
  for (const [key, value] of Object.entries(set)) {
    const last = statements.findLast((statement) => statement.key === key);
    if (last) edits.push({ start: last.start, end: last.end, body: envLine(key, value) });
    else appended.push(`${envLine(key, value)}\n`);
  }

  let out = text;
  for (const { start, end, body } of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, start) + body + out.slice(end);
  }
  if (appended.length > 0 && out !== "" && !out.endsWith("\n")) out += "\n";
  return out + appended.join("");
}

/**
 * The sandbox backend an existing Docker-tier install runs, read from its current `.env`: the
 * `SANDBOX_ADAPTER` it names, else `firecracker` when its `MODULES` loads that module (the
 * backend's only provider), else `docker`. Empty reads as absent.
 */
function installedSandboxAdapter(existing: EnvVars): string {
  const named = existing.SANDBOX_ADAPTER?.trim();
  if (named) return named;
  const modules = (existing.MODULES ?? "").split(",").map((id) => id.trim());
  return modules.includes("firecracker") ? "firecracker" : "docker";
}

export interface EnvUpgradeOptions {
  /**
   * The operator named the sandbox backend: its keys take the values of this install. The runner
   * token in particular must be the one the daemon is paired with. Otherwise the install keeps
   * the backend it runs, which an `.env` older than `SANDBOX_ADAPTER` does not name.
   */
  backendNamed: boolean;
  /**
   * A Tier 3 install rewritten to a lower tier: the bucket of the MinIO that is no longer
   * deployed goes too. The platform receives the whole `.env`, and a leftover `S3_BUCKET` would
   * point it at AWS instead of the tier's file volume.
   */
  leavesBundledMinio: boolean;
}

/**
 * The installed `.env` text brought up to date with what a fresh install of this CLI would write.
 *
 * A key the file already names keeps its line, whatever `fresh` holds: a new BETTER_AUTH_SECRET
 * ends every session, a new CONNECTION_ENCRYPTION_KEY makes every stored credential unreadable,
 * and a new POSTGRES_PASSWORD needs the same change on the server. The exceptions are the keys
 * the installer owns: `APPSTRATE_VERSION`, since the images must be the ones this CLI
 * orchestrates, and those of `opts`.
 */
export function upgradeEnvText(text: string, fresh: EnvVars, opts: EnvUpgradeOptions): string {
  const current = parseEnvFile(text);
  const present = new Set(envStatements(text).map(({ key }) => key));
  const owned = new Set(["APPSTRATE_VERSION"]);
  const target = { ...fresh };
  const remove: string[] = [];

  if (opts.backendNamed) {
    owned.add("SANDBOX_ADAPTER");
    if (fresh.SANDBOX_ADAPTER === "firecracker") {
      owned.add("FIRECRACKER_RUNNER_URL").add("FIRECRACKER_RUNNER_TOKEN");
      // The plaintext opt-in belongs to the runner URL it was given for.
      if (fresh.FIRECRACKER_RUNNER_TLS_REQUIRED) owned.add("FIRECRACKER_RUNNER_TLS_REQUIRED");
      else remove.push("FIRECRACKER_RUNNER_TLS_REQUIRED");
    }
  } else if (fresh.SANDBOX_ADAPTER !== undefined) {
    if (!current.SANDBOX_ADAPTER?.trim()) owned.add("SANDBOX_ADAPTER");
    target.SANDBOX_ADAPTER = installedSandboxAdapter(current);
  }
  if (opts.leavesBundledMinio) remove.push("S3_BUCKET", "S3_REGION");

  const set = Object.fromEntries(
    Object.entries(target).filter(
      ([key, value]) => !present.has(key) || (owned.has(key) && current[key] !== value),
    ),
  );
  return editEnvText(text, set, remove);
}

/** The body to write to `<dir>/.env`: the installed file upgraded, or a new one when there is none. */
export async function envFileBody(
  dir: string,
  fresh: EnvVars,
  opts: EnvUpgradeOptions,
): Promise<string> {
  const path = join(dir, ".env");
  if (!(await fileExists(path))) return renderEnvFile(fresh);
  return upgradeEnvText(await readFile(path, "utf8"), fresh, opts);
}

/**
 * Copy each of `files` (relative to `dir`, skipping any that don't
 * exist) to `<name>.backup` in the same dir. Returns the list of
 * basenames that were actually backed up — the caller passes this to
 * `restoreBackups` / `cleanupBackups`.
 *
 * A single `.backup` suffix (no timestamp) is deliberate: we only
 * keep ONE previous generation. Timestamped backups accumulate forever
 * and turn the install dir into a graveyard; the user has `git` or
 * their own backup story if they want deeper history.
 */
export async function backupFiles(dir: string, files: string[]): Promise<string[]> {
  const backedUp: string[] = [];
  for (const name of files) {
    const src = join(dir, name);
    if (!(await fileExists(src))) continue;
    const dst = join(dir, `${name}.backup`);
    await copyFile(src, dst);
    backedUp.push(name);
  }
  return backedUp;
}

/**
 * Restore each `<dir>/<name>` from `<dir>/<name>.backup`. The backup
 * file is preserved after restore — that's belt-and-braces in case
 * the restore itself is interrupted; a second call to this function
 * would still work.
 *
 * Throws on any single failure. Callers should treat the whole restore
 * as best-effort and surface the error so the user can investigate.
 */
export async function restoreBackups(dir: string, backedUp: string[]): Promise<void> {
  for (const name of backedUp) {
    const backup = join(dir, `${name}.backup`);
    const target = join(dir, name);
    await copyFile(backup, target);
  }
}

/**
 * Delete the `.backup` files produced by `backupFiles` after a
 * successful upgrade. Silently swallows missing-file errors — the
 * goal is to leave a clean dir, not to double-check our own state.
 */
export async function cleanupBackups(dir: string, backedUp: string[]): Promise<void> {
  for (const name of backedUp) {
    const backup = join(dir, `${name}.backup`);
    await unlink(backup).catch(() => {});
  }
}

/**
 * Convenience: atomically replace `<dir>/<name>` via `write-file-atomic`.
 * Used for the `.env` + compose writes so a crashed/killed process can
 * never leave a half-written file behind.
 *
 * `write-file-atomic` (the same primitive `keyring.ts` uses) gives us
 * what a naive `writeFile(tmp) + rename(tmp, path)` does NOT:
 *   - O_EXCL tmp file with a crypto-random suffix (so two concurrent
 *     `appstrate install` invocations can't collide on `.env.tmp`),
 *   - `fsync` on the tmp fd before the rename — without this, a power
 *     loss between rename and flush on ext4/xfs can leave `.env`
 *     existing but zero-byte, which would brick the next boot,
 *   - `fsync` on the parent dir after the rename so the directory
 *     entry itself is durable,
 *   - tmp cleanup on failure.
 *
 * Kept here (next to the backup helpers) rather than in `tier123.ts`
 * because the atomicity guarantee is an upgrade-safety feature, not
 * a tier-specific concern.
 */
export async function atomicReplace(path: string, body: string, mode?: number): Promise<void> {
  await writeFileAtomic(path, body, mode !== undefined ? { mode } : undefined);
}

/**
 * Wrap an upgrade step with rollback-on-failure semantics.
 *
 * Contract:
 *   - Calls `step`. If it resolves, calls `onSuccess` (e.g. cleanup
 *     backups) and returns the step's value.
 *   - If `step` rejects AND `backedUp` is non-empty, restores the
 *     backup files BEFORE re-throwing. The rethrown error message is
 *     augmented to explain what happened; a restore failure is
 *     surfaced separately so the user can escalate.
 *   - If `backedUp` is empty (fresh install), the error propagates
 *     unchanged — there's nothing to restore.
 *
 * Extracted from `commands/install.ts::installDockerTier` so the
 * rollback contract can be unit-tested without having to mock docker,
 * healthchecks, project-file sidecars, etc. The regression it guards
 * against: someone removes the `try/catch → restoreBackups` block and
 * the full-path integration test passes on the happy path while
 * silently losing its rollback-on-failure coverage.
 */
export async function runWithRollback<T>(
  dir: string,
  backedUp: string[],
  step: () => Promise<T>,
  onSuccess?: () => Promise<void>,
): Promise<T> {
  try {
    const result = await step();
    if (onSuccess) await onSuccess();
    return result;
  } catch (err) {
    if (backedUp.length === 0) throw err;
    try {
      await restoreBackups(dir, backedUp);
    } catch (restoreErr) {
      const originalMsg = getErrorMessage(err);
      const restoreMsg = getErrorMessage(restoreErr);
      // Two live failures here. `restoreErr` is the one this catch owns and
      // the one nothing else records, so it is the cause; the original
      // upgrade failure is re-thrown with its own `cause` on the other branch
      // and its message is already inlined above.
      throw new Error(
        `Upgrade failed (${originalMsg}). Rollback also failed (${restoreMsg}); ` +
          `.backup files are preserved in ${dir} for manual recovery.`,
        { cause: restoreErr },
      );
    }
    const msg = getErrorMessage(err);
    throw new Error(
      `Upgrade failed (${msg}). Original files restored from backup; ` +
        `run \`docker compose up -d\` in ${dir} to resume on the previous config.`,
      { cause: err },
    );
  }
}
