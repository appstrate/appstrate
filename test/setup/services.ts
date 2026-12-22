// SPDX-License-Identifier: Apache-2.0

/**
 * The services of `docker-compose.test.yml`, as one tier-3 test process sees them.
 *
 * - `bun test` uses the machine's shared stack (`sharedServices`): compose project
 *   `setup`, fixed ports, one database that each process drops and migrates again.
 * - `scripts/run-tests.ts` starts a stack for the run (`startStack`), on ports Docker
 *   picks, and removes it at the end. Each process of the run gets a database, a bucket
 *   and a Redis server of its own: `flushRedis()` is a FLUSHALL and Pub/Sub ignores
 *   database indexes, so sharing one server would not isolate them.
 */

import { join, resolve } from "node:path";
import { isAlive } from "./temp-dirs.ts";

export interface TestServices {
  databaseUrl: string;
  redisUrl: string;
  s3Endpoint: string;
  s3Bucket: string;
  /** The stack's Docker engine; null in a process that holds no `@run-tests docker` file. */
  dockerUrl: string | null;
}

/** Set by the runner on the processes it spawns: their `TestServices`, as JSON. */
export const SERVICES_ENV = "TEST_SERVICES";

/** Opt-in locally: the Docker suites are slow. GitHub Actions sets `CI=true`. */
export const dockerTestsEnabled = process.env.TEST_DOCKER === "1" || process.env.CI === "true";

const COMPOSE_FILE = join(import.meta.dir, "docker-compose.test.yml");
const DB_DIR = resolve(import.meta.dir, "../../packages/db");
const SHARED_PROJECT = "setup";
/** The database the compose file creates; `startStack` migrates it once and clones it. */
const DB_NAME = "appstrate_test";
const databaseUrl = (host: string, name: string) => `postgres://test:test@${host}/${name}`;

async function run(cmd: string[], options: { cwd?: string; env?: Record<string, string> } = {}) {
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`\`${cmd.join(" ")}\` failed (exit ${exitCode}):\n${stderr}${stdout}`);
  }
  return stdout;
}

const compose = (project: string, args: string[], env?: Record<string, string>) =>
  run(["docker", "compose", "-p", project, "-f", COMPOSE_FILE, ...args], { env });

/** Each statement on its own: `CREATE DATABASE` refuses a transaction block. */
const psql = (project: string, statements: string[]) =>
  run([
    ...["docker", "exec", `${project}-postgres-test-1`, "psql", "-U", "test", "-d", "postgres"],
    ...["-v", "ON_ERROR_STOP=1", ...statements.flatMap((statement) => ["-c", statement])],
  ]);

const createBuckets = (project: string, buckets: string[]) =>
  run([
    ...["docker", "exec", "-e", "MC_HOST_local=http://minioadmin:minioadmin@localhost:9000"],
    ...[`${project}-minio-test-1`, "mc", "mb", "--ignore-existing"],
    ...buckets.map((bucket) => `local/${bucket}`),
  ]);

const migrate = (url: string) =>
  run([process.execPath, "drizzle-kit", "migrate"], { cwd: DB_DIR, env: { DATABASE_URL: url } });

/** So that no Docker test waits for a pull. Best-effort: offline, the image may be there. */
const pullTestImage = (dockerUrl: string) =>
  run(["docker", "-H", dockerUrl.replace("http:", "tcp:"), "pull", "alpine:3.20"]).catch(() => {});

export async function sharedServices(): Promise<TestServices> {
  await compose(SHARED_PROJECT, ["up", "-d", "--wait"]);
  const services = {
    databaseUrl: process.env.TEST_DATABASE_URL ?? databaseUrl("localhost:5433", DB_NAME),
    redisUrl: process.env.TEST_REDIS_URL ?? "redis://localhost:6380",
    s3Endpoint: "http://localhost:9012",
    s3Bucket: "test-bucket",
    dockerUrl: "http://localhost:2375",
  };
  await createBuckets(SHARED_PROJECT, [services.s3Bucket]);
  await pullTestImage(services.dockerUrl);
  // PostgreSQL refuses the DROP while another process is connected to the database.
  await psql(SHARED_PROJECT, [
    `DROP DATABASE IF EXISTS ${DB_NAME}`,
    `CREATE DATABASE ${DB_NAME}`,
  ]).catch((err: Error) => {
    throw new Error(
      "Cannot reset the shared test database. If another test run is using it, use " +
        "`bun run test:tier3 <path>`, which starts services of its own.\n" +
        err.message,
    );
  });
  await migrate(services.databaseUrl);
  return services;
}

const OWN_PROJECT = /^appstrate-test-(\d+)$/;
const ownProject = `appstrate-test-${process.pid}`;

const down = (project: string) => [
  ...["docker", "compose", "-p", project, "-f", COMPOSE_FILE],
  ...["down", "--volumes", "--remove-orphans", "--timeout", "0"],
];

/** Remove the stacks of runs that ended before their teardown (killed). */
async function sweepDeadStacks(): Promise<void> {
  const projects = (await run(["docker", "compose", "ls", "--all", "--quiet"])).split("\n");
  await Promise.all(
    projects.map(async (project) => {
      const owner = OWN_PROJECT.exec(project)?.[1];
      // A failure here is another run sweeping the same stack.
      if (owner && !isAlive(Number(owner))) await run(down(project)).catch(() => {});
    }),
  );
}

export interface TestStack {
  /** One entry per process. */
  services: TestServices[];
  /**
   * The URL of the stack's Docker engine, once it answers. It takes several times longer
   * to start than the rest, so only the process that needs it waits.
   */
  dockerUrl: Promise<string | null>;
}

/** Start this process's stack. The caller owns its removal: `stopStack()`, whatever happens. */
export async function startStack(processes: number, withDocker: boolean): Promise<TestStack> {
  await sweepDeadStacks();
  const anyPort = "127.0.0.1:0";
  const up = (args: string[]) =>
    compose(ownProject, ["up", "-d", ...args], {
      TEST_POSTGRES_PORT: anyPort,
      TEST_REDIS_PORT: anyPort,
      TEST_MINIO_PORT: anyPort,
      TEST_DIND_PORT: anyPort,
      // One process pools up to 20 connections for the platform and more for a module's own
      // client; eight of them have been seen holding 149 at once.
      TEST_POSTGRES_MAX_CONNECTIONS: "500",
    });
  const base = [
    `--scale=redis-test=${processes}`,
    ...["postgres-test", "redis-test", "minio-test"],
  ];
  await up(base);
  /** `127.0.0.1:<port>` of each container, whose service publishes a single port. */
  const addresses = async (containers: string[]) =>
    (
      await run([
        ...["docker", "inspect", "--format"],
        "{{range .NetworkSettings.Ports}}{{range .}}{{.HostIp}}:{{.HostPort}}{{end}}{{end}}",
        ...containers.map((container) => `${ownProject}-${container}`),
      ])
    )
      .trim()
      .split("\n");

  const startDocker = async () => {
    await up(["--wait", "dind-test"]);
    const url = `http://${(await addresses(["dind-test-1"]))[0]}`;
    await pullTestImage(url);
    return url;
  };
  const dockerUrl = withDocker ? startDocker() : Promise.resolve(null);
  // Its failure belongs to whoever awaits it, not to the unhandled-rejection handler.
  dockerUrl.catch(() => {});

  await up(["--wait", ...base]);
  const names = Array.from({ length: processes }, (_, i) => `test-${i + 1}`);
  const [postgres, minio, ...redis] = await addresses([
    "postgres-test-1",
    "minio-test-1",
    ...names.map((_, i) => `redis-test-${i + 1}`),
  ]);
  await Promise.all([
    createBuckets(ownProject, names),
    migrate(databaseUrl(postgres!, DB_NAME)).then(() =>
      psql(
        ownProject,
        names.map((name) => `CREATE DATABASE "${name}" TEMPLATE ${DB_NAME}`),
      ),
    ),
  ]);
  return {
    services: names.map((name, i) => ({
      databaseUrl: databaseUrl(postgres!, name),
      redisUrl: `redis://${redis[i]}`,
      s3Endpoint: `http://${minio}`,
      s3Bucket: name,
      dockerUrl: null,
    })),
    dockerUrl,
  };
}

/** Synchronous, so that a signal handler can finish it before the process exits. */
export function stopStack(): void {
  const result = Bun.spawnSync(down(ownProject), { stdout: "ignore", stderr: "pipe" });
  if (result.exitCode !== 0) {
    console.error(`Could not remove the test stack ${ownProject}:\n${result.stderr.toString()}`);
  }
}
