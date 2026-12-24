// SPDX-License-Identifier: Apache-2.0

/**
 * A connection of a local integration is refused at creation when a host its `authorized_uris` take
 * from the connection is one the runner's egress floor refuses: every spelling the floor reads as
 * private, whatever the operator's allowlist, and never a host the manifest names itself.
 */

import { describe, it, expect } from "bun:test";
import { _resetCacheForTesting as resetEnvCache } from "@appstrate/env";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { ApiError } from "../../src/lib/errors.ts";
import { assertRunnerReachesConnection } from "../../src/services/connect/runner-reach.ts";

const manifest = (kind: string) => ({ source: { kind } }) as unknown as IntegrationManifest;
const HOST_PORT = "tcp://{$credential.host}:{$credential.port}";

/** The fields refused, or `null` when the connection passes. */
function refused(
  uris: string[],
  fields: Record<string, string>,
  opts: { kind?: string; variables?: Record<string, string> } = {},
): string[] | null {
  try {
    assertRunnerReachesConnection(manifest(opts.kind ?? "local"), uris, fields, opts.variables);
    return null;
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    expect(err.status).toBe(400);
    const items = err.fieldErrors ?? [];
    for (const { message } of items) {
      expect(message).toStartWith("runs cannot reach this host");
      for (const value of Object.values(fields)) expect(message).not.toContain(value);
    }
    return items.map((item) => item.field);
  }
}

describe("assertRunnerReachesConnection", () => {
  it.each([
    ["127.0.0.1", "loopback"],
    ["2130706433", "loopback, as one decimal number"],
    ["0x7f000001", "loopback, in hexadecimal"],
    ["127.1", "loopback, shortened"],
    ["LOCALHOST", "localhost, upper case"],
    ["db.localhost", "a *.localhost name"],
    ["10.1.2.3", "RFC 1918"],
    ["172.16.0.9", "RFC 1918"],
    ["192.168.1.10.", "RFC 1918, with a trailing dot"],
    ["169.254.169.254", "link-local, cloud metadata"],
    ["100.100.100.200", "shared address space"],
    ["0.0.0.0", "unspecified"],
    ["host.docker.internal", "the docker host"],
  ])("refuses %s (%s), in any scheme", (host) => {
    for (const uri of [HOST_PORT, "ssh://{$credential.host}:22", "https://{$credential.host}/**"]) {
      expect(refused([uri], { host, port: "5432" })).toEqual(["credentials.host"]);
    }
  });

  it.each(["db.example.com", "203.0.113.7", "8.8.8.8", "134744072"])("accepts %s", (host) => {
    expect(refused([HOST_PORT], { host, port: "5432" })).toBeNull();
  });

  it("refuses a private literal even when the operator allowlists it", () => {
    const prev = process.env.EGRESS_ALLOW_INTERNAL_HOSTS;
    process.env.EGRESS_ALLOW_INTERNAL_HOSTS = "10.1.2.3";
    resetEnvCache();
    try {
      expect(refused([HOST_PORT], { host: "10.1.2.3", port: "1" })).toEqual(["credentials.host"]);
    } finally {
      if (prev === undefined) delete process.env.EGRESS_ALLOW_INTERNAL_HOSTS;
      else process.env.EGRESS_ALLOW_INTERNAL_HOSTS = prev;
      resetEnvCache();
    }
  });

  it("reads the host inside a URL the user entered", () => {
    const uris = ["{$credential.base_url}/**"];
    expect(refused(uris, { base_url: "http://10.1.2.3:8080" })).toEqual(["credentials.base_url"]);
    expect(refused(uris, { base_url: "http://[::1]:8080" })).toEqual(["credentials.base_url"]);
    expect(refused(uris, { base_url: "https://db.example.com" })).toBeNull();
  });

  it("reads a host taken from a connection variable", () => {
    const uris = ["https://{$variable.host}/**"];
    const variables = { host: "db.localhost" };
    expect(refused(uris, {}, { variables })).toEqual(["variables.host"]);
  });

  it("names each refused field once", () => {
    const uris = [HOST_PORT, "tcp://{$credential.host}:1", "tcp://{$credential.replica}:1"];
    const fields = { host: "10.0.0.1", replica: "10.0.0.2", port: "5432" };
    expect(refused(uris, fields)).toEqual(["credentials.host", "credentials.replica"]);
  });

  // A field the entries do not name is not dialed by the runner: a database behind an SSH server.
  it("does not judge a host no entry names", () => {
    const fields = { ssh_host: "bastion.example.com", host: "10.0.0.5" };
    expect(refused(["ssh://{$credential.ssh_host}:22"], fields)).toBeNull();
  });

  // The manifest's author chose it, not the user: the sidecar alone judges it.
  it("does not judge a host the manifest names", () => {
    expect(refused(["tcp://10.0.0.5:5432"], {})).toBeNull();
    expect(refused(["tcp://10.0.0.5:{$credential.port}"], { port: "5432" })).toBeNull();
  });

  it("leaves other source kinds and unrenderable entries to their own checks", () => {
    const fields = { host: "10.1.2.3", port: "5432" };
    expect(refused([HOST_PORT], fields, { kind: "none" })).toBeNull();
    expect(refused([HOST_PORT], fields, { kind: "remote" })).toBeNull();
    expect(refused([HOST_PORT], { host: "10.1.2.3" })).toBeNull();
  });
});
