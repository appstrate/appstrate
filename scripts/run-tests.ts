// SPDX-License-Identifier: Apache-2.0
/// <reference types="bun" />

/**
 * The test suite, split across processes. `bun run test:tier3` is this script,
 * `bun run test:tier0` the same with `TEST_TIER=0`.
 *
 * `bun test` runs every file in one process, on one core. Measured on
 * `apps/api/test/integration` in tier 0: 412 s in one process, 63 s over six,
 * same pass/skip counts. What allows it is that the processes share nothing. In
 * tier 0 each one owns a PGlite directory, a storage directory and in-memory
 * infra. In tier 3 the runner starts a stack of services for the run, gives each
 * process a database, a Redis server and a bucket of its own, and removes the
 * stack at the end (`test/setup/services.ts`), so two runs at once on a machine
 * share nothing either.
 *
 *   bun scripts/run-tests.ts [path-filter…] [--shards=N] [--partition=I/K] [bun test flags…]
 *
 * - A path filter keeps the files whose repo-relative path contains it, as the
 *   positional arguments of `bun test` do.
 * - `--shards=N` — processes to run. Default: `APPSTRATE_TEST_SHARDS`, else the
 *   available cores minus two, capped at 8.
 * - `--partition=I/K` — run only the I-th of K slices of the file list (one per
 *   machine). The slicing weighs files by size alone, so every machine computes
 *   the same K slices and together they cover the list exactly once.
 * - `--path-ignore-patterns=GLOB` — ADDED to bunfig's `pathIgnorePatterns`
 *   (where `bun test` would replace them).
 * - `--timeout` defaults to 15 000 ms (Bun's own default is 5 000).
 * - Any other flag is handed to every `bun test` unchanged. With `--coverage`
 *   and more than one process, each writes its report to `<coverage-dir>/shard-<n>/`.
 *
 * Files are collected from git (tracked, plus untracked files git does not
 * ignore), which keeps local scratch directories and nested worktrees out of a
 * run. Modules the current tier cannot load are excluded the way the preload
 * declines them (`test/setup/modules.ts`).
 *
 * A line `// @run-tests <kind> — <reason>` in a test file constrains where it runs:
 * - `exclusive` — it changes the shared checkout (deletes or rewrites a tracked
 *   file and restores it): in a process of its own after the others, never while
 *   another process may read that file.
 * - `docker` — it needs the tier-3 Docker engine: with the other `docker` files,
 *   in one process of one slice, the only one given an engine. That process starts
 *   when the engine is up, the others do not wait for it. Where the Docker tests
 *   are off (`dockerTestsEnabled`) no engine starts and the marker has no effect.
 *
 * The files are dealt to the processes by their measured duration, kept per tier in
 * `node_modules/.cache/appstrate-test/` and refreshed by every run; a file never
 * measured is weighed by its size. Each process's output is printed when it
 * finishes, then one summary for the whole run.
 */

import { availableParallelism } from "node:os";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { discoverModules, loadModuleRequirements, skipsInTier } from "../test/setup/modules.ts";
import {
  dockerTestsEnabled,
  SERVICES_ENV,
  startStack,
  stopStack,
  type TestStack,
} from "../test/setup/services.ts";

const ROOT = resolve(import.meta.dir, "..");
const TIER0 = process.env.TEST_TIER === "0";
const CACHE_DIR = join(ROOT, "node_modules/.cache/appstrate-test");
const TIMINGS_FILE = join(CACHE_DIR, `timings-tier${TIER0 ? 0 : 3}.json`);
const TEST_TIMEOUT_MS = 15_000;
const MARKER = /^\/\/ @run-tests (\S+)/m;
/** The file names `bun test` collects. */
const TEST_FILE = /[._](test|spec)\.(js|jsx|ts|tsx)$/;
/** `bun test` flags whose value may come as the NEXT argument. */
const VALUE_FLAGS = new Set([
  "-t",
  "--test-name-pattern",
  "--timeout",
  "--rerun-each",
  "--preload",
  "--max-concurrency",
  "--seed",
  "--reporter",
  "--reporter-outfile",
  "--coverage-reporter",
  "--coverage-dir",
]);

export interface Options {
  shards?: number;
  partition?: { index: number; count: number };
  filters: string[];
  ignores: string[];
  forwarded: string[];
}

export function parseArgs(argv: readonly string[]): Options {
  const options: Options = { filters: [], ignores: [], forwarded: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.indexOf("=");
    const flag = arg.startsWith("-") && eq > 0 ? arg.slice(0, eq) : arg;
    const value = (): string => {
      const inline = eq > 0 && arg.startsWith("-") ? arg.slice(eq + 1) : argv[++i];
      if (inline === undefined) throw new Error(`${flag} needs a value.`);
      return inline;
    };
    if (flag === "--shards") {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 1) throw new Error("--shards must be a positive integer.");
      options.shards = n;
    } else if (flag === "--partition") {
      const match = /^(\d+)\/(\d+)$/.exec(value());
      const index = Number(match?.[1]);
      const count = Number(match?.[2]);
      if (!match || index < 1 || index > count) {
        throw new Error("--partition must be I/K with 1 <= I <= K, e.g. --partition=2/3.");
      }
      options.partition = { index, count };
    } else if (flag === "--path-ignore-patterns") {
      options.ignores.push(value());
    } else if (arg.startsWith("-")) {
      options.forwarded.push(arg);
      if (eq < 0 && VALUE_FLAGS.has(arg)) options.forwarded.push(value());
    } else {
      // `resolve` drops a trailing slash, and with it the difference between
      // `test/integration/` (that directory) and `test/integration` (also
      // every `test/integration-*.test.ts` file).
      const rel = relative(ROOT, resolve(arg));
      options.filters.push(arg.endsWith("/") ? `${rel}/` : rel);
    }
  }
  return options;
}

export async function collectFiles(options: Options): Promise<string[]> {
  const bunfig = Bun.TOML.parse(await Bun.file(join(ROOT, "bunfig.toml")).text()) as {
    test?: { pathIgnorePatterns?: string[] };
  };
  const ignores = [...(bunfig.test?.pathIgnorePatterns ?? []), ...options.ignores];
  for (const { dir } of discoverModules(ROOT)) {
    if (!skipsInTier(await loadModuleRequirements(dir), TIER0)) continue;
    const rel = relative(ROOT, dir);
    ignores.push(`${rel}/**`);
    console.log(`tier0: excluding ${rel} — it requires a real PostgreSQL.`);
  }
  const globs = ignores.map((pattern) => new Bun.Glob(pattern));

  const listed = Bun.spawnSync(
    ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    {
      cwd: ROOT,
      stderr: "inherit",
    },
  );
  if (listed.exitCode !== 0) throw new Error("git ls-files failed — run this from the repository.");
  const files = new Set(
    listed.stdout
      .toString()
      .split("\0")
      .filter((file) => TEST_FILE.test(file))
      .filter((file) => !globs.some((glob) => glob.match(file)))
      .filter(
        (file) => options.filters.length === 0 || options.filters.some((f) => file.includes(f)),
      )
      // A tracked file deleted in the worktree is still in the index.
      .filter((file) => existsSync(join(ROOT, file))),
  );
  return [...files].sort();
}

/** The kind a file's `@run-tests` marker names, if it carries one. */
export async function markerOf(file: string): Promise<"exclusive" | "docker" | undefined> {
  const kind = MARKER.exec(await Bun.file(join(ROOT, file)).text())?.[1];
  if (kind === undefined || kind === "exclusive" || kind === "docker") return kind;
  throw new Error(`${file}: unknown marker \`@run-tests ${kind}\` — exclusive or docker.`);
}

/**
 * Longest-processing-time first: each file, heaviest first, to the lightest bin.
 * The files of `together` are dealt as one.
 */
export function deal(
  files: readonly string[],
  bins: number,
  weight: (file: string) => number,
  together: ReadonlySet<string> = new Set(),
): string[][] {
  const kept = files.filter((file) => together.has(file)).sort();
  const heaviestFirst = [
    ...files.filter((file) => !together.has(file)).map((file) => [file]),
    ...(kept.length > 0 ? [kept] : []),
  ]
    .map((group) => ({ group, load: group.reduce((sum, file) => sum + weight(file), 0) }))
    .sort((a, b) => b.load - a.load || a.group[0]!.localeCompare(b.group[0]!));
  const loads = Array.from({ length: bins }, () => ({ load: 0, files: [] as string[] }));
  for (const { group, load } of heaviestFirst) {
    const lightest = loads.reduce((min, bin) => (bin.load < min.load ? bin : min));
    lightest.files.push(...group);
    lightest.load += load;
  }
  return loads.map((bin) => bin.files);
}

async function readTimings(): Promise<Record<string, number>> {
  try {
    return (await Bun.file(TIMINGS_FILE).json()) as Record<string, number>;
  } catch {
    return {};
  }
}

/** Seconds per file, summed from a `bun test --reporter=junit` report. */
async function junitTimings(path: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!(await Bun.file(path).exists())) return out;
  const xml = await Bun.file(path).text();
  for (const m of xml.matchAll(/<testcase [^>]*?time="([\d.]+)" file="([^"]+)"/g)) {
    out.set(m[2]!, (out.get(m[2]!) ?? 0) + Number(m[1]));
  }
  return out;
}

interface ShardResult {
  index: number;
  files: number;
  exitCode: number;
  seconds: number;
  output: string;
}

const COUNTS = /^\s*(\d+) (pass|fail|skip|todo|errors?)\b/gm;
// eslint-disable-next-line no-control-regex -- ANSI escape sequences.
const ANSI = /\u001b\[[0-9;]*m/g;

function counts(output: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of output.matchAll(COUNTS)) {
    const key = m[2]!.startsWith("error") ? "errors" : m[2]!;
    out[key] = (out[key] ?? 0) + Number(m[1]);
  }
  return out;
}

function withCoverageDir(forwarded: readonly string[], shard: number): string[] {
  if (!forwarded.includes("--coverage")) return [...forwarded];
  let dir = "coverage";
  const rest: string[] = [];
  for (let i = 0; i < forwarded.length; i++) {
    const arg = forwarded[i]!;
    if (arg === "--coverage-dir") dir = forwarded[++i]!;
    else if (arg.startsWith("--coverage-dir=")) dir = arg.slice("--coverage-dir=".length);
    else rest.push(arg);
  }
  return [...rest, `--coverage-dir=${join(dir, `shard-${shard}`)}`];
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const files = await collectFiles(options);
  if (files.length === 0) {
    console.error("No test file matches.");
    return 1;
  }

  const marked = new Map(
    await Promise.all(files.map(async (f) => [f, await markerOf(f)] as const)),
  );
  const docker = new Set(
    TIER0 || !dockerTestsEnabled ? [] : files.filter((file) => marked.get(file) === "docker"),
  );

  let selected = files;
  if (options.partition) {
    const { index, count } = options.partition;
    const size = (file: string) => Bun.file(join(ROOT, file)).size;
    selected = deal(files, count, size, docker)[index - 1]!;
    console.log(`partition ${index}/${count}: ${selected.length} of ${files.length} files`);
  }

  const requested = options.shards ?? (Number(process.env.APPSTRATE_TEST_SHARDS) || undefined);
  const defaultShards = Math.max(1, Math.min(8, availableParallelism() - 2));
  const shardCount = Math.min(selected.length, requested ?? defaultShards);

  const timings = await readTimings();
  let measuredSeconds = 0;
  let measuredBytes = 0;
  for (const file of selected) {
    if (timings[file] === undefined) continue;
    measuredSeconds += timings[file];
    measuredBytes += Bun.file(join(ROOT, file)).size;
  }
  const secondsPerByte = measuredBytes > 0 ? measuredSeconds / measuredBytes : 1 / 2000;
  // A single process takes everything, marked files included.
  const apart = (test: (file: string) => boolean) => (shardCount > 1 ? selected.filter(test) : []);
  const exclusive = apart((file) => marked.get(file) === "exclusive");
  const dockerShard = apart((file) => docker.has(file));
  const shards = [
    ...deal(
      selected.filter((file) => !exclusive.includes(file) && !dockerShard.includes(file)),
      shardCount,
      (file) => timings[file] ?? Bun.file(join(ROOT, file)).size * secondsPerByte,
    ),
    dockerShard,
  ]
    .filter((shard) => shard.length > 0)
    // Each process runs its files in path order, the order a plain `bun test`
    // uses: a file that leaves process-wide state behind then meets the same
    // neighbours it always has, instead of whatever the weights paired it with.
    .map((shard) => [...shard].sort());

  mkdirSync(CACHE_DIR, { recursive: true });
  const ownsReporter = !options.forwarded.some((arg) => arg.startsWith("--reporter"));
  // The suite's per-test timeout. Only the command line can set it for every
  // file: bunfig has no such key, and `setDefaultTimeout()` in a preload holds
  // for the first file only — Bun restores its 5 s default for the next.
  if (!options.forwarded.some((arg) => arg.startsWith("--timeout"))) {
    options.forwarded.push(`--timeout=${TEST_TIMEOUT_MS}`);
  }
  const processes = shards.length + (exclusive.length > 0 ? 1 : 0);
  const live = processes === 1;
  const started = performance.now();
  if (!live) {
    console.log(`${selected.length} test files in ${processes} processes (tier ${TIER0 ? 0 : 3})…`);
  }

  const running = new Set<Bun.Subprocess>();
  let stack: TestStack | undefined;
  const release = () => {
    for (const proc of running) proc.kill();
    if (!TIER0) stopStack();
  };

  const runShard = async (
    shardFiles: readonly string[],
    index: number,
  ): Promise<ShardResult & { junit: string }> => {
    const services = stack && {
      ...stack.services[index - 1]!,
      ...(shardFiles.some((file) => docker.has(file)) && { dockerUrl: await stack.dockerUrl }),
    };
    const junit = join(CACHE_DIR, `junit-${process.pid}-${index}.xml`);
    const cmd = [
      // The runner's own binary, so a run started under a pinned Bun
      // (`bunx bun@<version> scripts/run-tests.ts`) tests under that Bun.
      process.execPath,
      "test",
      ...(live ? options.forwarded : withCoverageDir(options.forwarded, index)),
      ...(ownsReporter ? ["--reporter=junit", `--reporter-outfile=${junit}`] : []),
      ...shardFiles.map((file) => `./${file}`),
    ];
    const proc = Bun.spawn(cmd, {
      cwd: ROOT,
      env: { ...process.env, ...(services && { [SERVICES_ENV]: JSON.stringify(services) }) },
      stdin: "ignore",
      stdout: live ? "inherit" : "pipe",
      stderr: live ? "inherit" : "pipe",
    });
    running.add(proc);
    const output = live
      ? ""
      : (
          await Promise.all([
            new Response(proc.stdout as ReadableStream).text(),
            new Response(proc.stderr as ReadableStream).text(),
          ])
        )
          .join("\n")
          .replace(ANSI, "");
    const exitCode = await proc.exited;
    running.delete(proc);
    const seconds = (performance.now() - started) / 1000;
    if (!live) {
      const c = counts(output);
      console.log(
        `\n════ process ${index}/${processes} — ${shardFiles.length} files, ${seconds.toFixed(0)} s, ` +
          `exit ${exitCode} ════\n${output.trimEnd()}`,
      );
      console.error(
        `${exitCode === 0 ? "✓" : "✗"} process ${index}/${processes} done: ` +
          `${c.pass ?? 0} pass, ${c.fail ?? 0} fail (${seconds.toFixed(0)} s)`,
      );
    }
    return { index, files: shardFiles.length, exitCode, seconds, output, junit };
  };

  const results: (ShardResult & { junit: string })[] = [];
  if (!TIER0) {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.once(signal, () => {
        release();
        process.exit(1);
      });
    }
  }
  try {
    if (!TIER0) {
      stack = await startStack(
        processes,
        selected.some((file) => docker.has(file)),
      );
      console.log(`services ready (${((performance.now() - started) / 1000).toFixed(0)} s)`);
    }
    results.push(
      ...(await Promise.all(shards.map((shardFiles, i) => runShard(shardFiles, i + 1)))),
    );
    if (exclusive.length > 0) results.push(await runShard(exclusive, processes));
  } finally {
    release();
  }

  if (ownsReporter) {
    for (const { junit } of results) {
      for (const [file, seconds] of await junitTimings(junit)) timings[file] = seconds;
      rmSync(junit, { force: true });
    }
    await Bun.write(TIMINGS_FILE, JSON.stringify(timings));
  }

  const failed = results.filter((r) => r.exitCode !== 0);
  if (!live) {
    const total = counts(results.map((r) => r.output).join("\n"));
    const failures = results.flatMap((r) =>
      r.output.split("\n").filter((line) => line.startsWith("(fail)")),
    );
    const wall = ((performance.now() - started) / 1000).toFixed(0);
    console.log(
      `\n════ ${selected.length} files, ${processes} processes, ${wall} s ════\n` +
        ` ${total.pass ?? 0} pass\n ${total.skip ?? 0} skip\n ${total.fail ?? 0} fail\n` +
        (total.errors ? ` ${total.errors} errors\n` : "") +
        (failures.length ? `\n${failures.join("\n")}\n` : "") +
        (failed.length
          ? `\nFailed processes: ${failed.map((r) => `${r.index} (exit ${r.exitCode})`).join(", ")}`
          : ""),
    );
  }
  return failed.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(await main());
