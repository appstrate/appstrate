// SPDX-License-Identifier: Apache-2.0

/**
 * A connection is refused at creation when the host its runner dials is one the
 * runner's egress floor refuses. What is pinned here is the parity with that
 * floor: every spelling of an address the floor reads as private is refused,
 * the operator's allowlist exempts nothing (it never exempts a host entered on
 * a connection), and an auth whose host the runner does not dial is not read.
 */

import { describe, it, expect } from "bun:test";
import { _resetCacheForTesting as resetEnvCache } from "@appstrate/env";
import { ApiError } from "../../src/lib/errors.ts";
import { assertRunnerReachesConnection } from "../../src/services/connect/runner-reach.ts";

const SQL_ID = "@appstrate/sql";

function refusal(packageId: string, authKey: string, credentials: Record<string, unknown>) {
  try {
    assertRunnerReachesConnection(packageId, authKey, credentials);
    return null;
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    return { status: err.status, param: err.param, detail: err.message };
  }
}

describe("assertRunnerReachesConnection — @appstrate/sql, direct", () => {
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
  ])("refuses %s (%s)", (host) => {
    expect(refusal(SQL_ID, "direct", { host })).toEqual({
      status: 400,
      param: "credentials.host",
      detail:
        "runs cannot reach this host: it is a private, loopback or link-local address, " +
        "which the integration runner's egress refuses for a host entered on the connection",
    });
  });

  it.each(["db.example.com", "203.0.113.7", "8.8.8.8"])("accepts %s", (host) => {
    expect(refusal(SQL_ID, "direct", { host })).toBeNull();
  });

  // The runner's floor exempts an allowlisted host only when the manifest names it
  // literally; a host rendered from a connection value never is.
  it("refuses a private literal even when the operator allowlists it", () => {
    const prev = process.env.EGRESS_ALLOW_INTERNAL_HOSTS;
    process.env.EGRESS_ALLOW_INTERNAL_HOSTS = "10.1.2.3";
    resetEnvCache();
    try {
      expect(refusal(SQL_ID, "direct", { host: "10.1.2.3" })?.status).toBe(400);
    } finally {
      if (prev === undefined) delete process.env.EGRESS_ALLOW_INTERNAL_HOSTS;
      else process.env.EGRESS_ALLOW_INTERNAL_HOSTS = prev;
      resetEnvCache();
    }
  });
});

describe("assertRunnerReachesConnection — @appstrate/sql, tunnel", () => {
  it.each(["10.1.2.3", "127.0.0.1", "169.254.169.254"])(
    "refuses %s as the SSH server, the only host its runner dials",
    (ssh_host) => {
      expect(refusal(SQL_ID, "tunnel", { ssh_host, host: "db.example.com" })).toEqual({
        status: 400,
        param: "credentials.ssh_host",
        detail:
          "runs cannot reach this host: it is a private, loopback or link-local address, " +
          "which the integration runner's egress refuses for a host entered on the connection",
      });
    },
  );

  // The database's address is the SSH server's to reach, often one only it can.
  it.each(["127.0.0.1", "10.0.0.5", "localhost"])(
    "never judges the database's host, %s here",
    (host) => {
      expect(refusal(SQL_ID, "tunnel", { ssh_host: "bastion.example.com", host })).toBeNull();
    },
  );
});

describe("assertRunnerReachesConnection — what it does not read", () => {
  it("reads no field of an auth it does not list", () => {
    expect(refusal(SQL_ID, "other", { host: "10.1.2.3" })).toBeNull();
    expect(refusal("@myorg/sql", "direct", { host: "10.1.2.3" })).toBeNull();
    // `@appstrate/ssh` refuses its host in its own provisioner, before this check.
    expect(refusal("@appstrate/ssh", "primary", { host: "10.1.2.3" })).toBeNull();
  });

  it("leaves a missing host to the schema", () => {
    expect(refusal(SQL_ID, "direct", {})).toBeNull();
  });
});

describe("assertRunnerReachesConnection — the host as it is rendered", () => {
  // The schema coerces a JSON number, and the address is rendered from its digits.
  it.each([167772161, 2130706433])("refuses %d, a private address sent as a number", (host) => {
    expect(refusal(SQL_ID, "direct", { host })?.param).toBe("credentials.host");
  });

  it("accepts a number that renders as a public address", () => {
    expect(refusal(SQL_ID, "direct", { host: 134744072 })).toBeNull();
  });

  it("refuses 127.1, rendered as the short form of 127.0.0.1", () => {
    expect(refusal(SQL_ID, "direct", { host: 127.1 })?.param).toBe("credentials.host");
  });

  it("accepts true, rendered as the name true", () => {
    expect(refusal(SQL_ID, "direct", { host: true })).toBeNull();
  });
});
