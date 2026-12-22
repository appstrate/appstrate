// SPDX-License-Identifier: Apache-2.0

/** What the docker suites of the SQL integration share: a command runner and the certificates. */

import { spawnSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The name the test certificate is issued to. */
export const NAME = "db.sql-test.example";

export function run(cmd: string[], env: Record<string, string | undefined> = {}): string {
  const res = spawnSync(cmd[0]!, cmd.slice(1), {
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`${cmd.join(" ")} failed (${res.status}): ${res.stderr}${res.stdout}`);
  }
  return res.stdout;
}

/** A CA, an unrelated CA, and a server certificate for NAME signed by the first. */
export function generateCerts(dir: string): void {
  const ssl = (...args: string[]) => run(["openssl", ...args]);
  const key = (name: string) => ["-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, name)];
  ssl(
    "req",
    "-x509",
    ...key("ca.key"),
    "-days",
    "2",
    "-subj",
    "/CN=sql-test-ca",
    "-out",
    join(dir, "ca.crt"),
  );
  ssl(
    "req",
    "-x509",
    ...key("wrong-ca.key"),
    "-days",
    "2",
    "-subj",
    "/CN=wrong-ca",
    "-out",
    join(dir, "wrong-ca.crt"),
  );
  ssl("req", ...key("server.key"), "-subj", `/CN=${NAME}`, "-out", join(dir, "server.csr"));
  writeFileSync(
    join(dir, "ext.cnf"),
    `subjectAltName=DNS:${NAME}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`,
  );
  ssl(
    "x509",
    "-req",
    "-in",
    join(dir, "server.csr"),
    "-CA",
    join(dir, "ca.crt"),
    "-CAkey",
    join(dir, "ca.key"),
    "-CAcreateserial",
    "-days",
    "2",
    "-extfile",
    join(dir, "ext.cnf"),
    "-out",
    join(dir, "server.crt"),
  );
  // Read by mysqld (another uid) through the bind mount.
  chmodSync(join(dir, "server.key"), 0o644);
  chmodSync(dir, 0o755);
}
