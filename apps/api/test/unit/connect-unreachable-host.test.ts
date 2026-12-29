// SPDX-License-Identifier: Apache-2.0

/**
 * A host an `authorized_uris` entry takes from a connection field is refused when no call could
 * reach it: every spelling the egress floor reads as private, or one the matcher never matches.
 * Never a host the manifest names itself.
 */

import { describe, it, expect } from "bun:test";
import { matchesAuthorizedUriSpec } from "@appstrate/afps-shared/authorized-uris";
import { unreachableHostFields } from "../../src/services/connect/fields-strategy.ts";

const HOST_PORT = "tcp://{$credential.host}:{$credential.port}";
const HTTPS_HOST = "https://{$credential.host}/**";

describe("unreachableHostFields", () => {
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
  ])("names the field of %s (%s), in any scheme", (host) => {
    for (const uri of [HOST_PORT, "ssh://{$credential.host}:22", HTTPS_HOST]) {
      expect(unreachableHostFields([uri], { host, port: "5432" })).toEqual(["host"]);
    }
  });

  it.each(["db.example.com", "DB.Example.com", "203.0.113.7", "8.8.8.8"])(
    "accepts %s, in any scheme",
    (host) => {
      for (const uri of [HOST_PORT, "ssh://{$credential.host}:22", HTTPS_HOST]) {
        expect(unreachableHostFields([uri], { host, port: "5432" })).toEqual([]);
      }
    },
  );

  // 8.8.8.8 as one number: public, but the entry it renders authorizes no URL at all.
  it("names the field of a public host spelled so that no URL matches its entry", () => {
    expect(matchesAuthorizedUriSpec("https://134744072/**", "https://134744072/x")).toBe(false);
    expect(unreachableHostFields([HTTPS_HOST], { host: "134744072" })).toEqual(["host"]);
  });

  it("reads the host inside a URL the user entered", () => {
    for (const uri of ["{$credential.base_url}/**", "{$credential.base_url}"]) {
      const judged = (base_url: string) => unreachableHostFields([uri], { base_url });
      expect(judged("http://10.1.2.3:8080/hook")).toEqual(["base_url"]);
      expect(judged("http://[::1]:8080")).toEqual(["base_url"]);
      expect(judged("https://db.example.com/hook")).toEqual([]);
    }
  });

  it("names each field once", () => {
    const uris = [HOST_PORT, "tcp://{$credential.host}:1", "tcp://{$credential.replica}:1"];
    const fields = { host: "10.0.0.1", replica: "10.0.0.2", port: "5432" };
    expect(unreachableHostFields(uris, fields)).toEqual(["host", "replica"]);
  });

  // Nothing dials a field no entry names: a database behind an SSH server.
  it("does not judge a field no entry takes its host from", () => {
    const fields = { ssh_host: "bastion.example.com", host: "10.0.0.5", port: "22" };
    expect(
      unreachableHostFields(["ssh://{$credential.ssh_host}:{$credential.port}"], fields),
    ).toEqual([]);
  });

  // The manifest's author chose it: the operator's allowlist decides, at the call.
  it("does not judge a host the manifest names", () => {
    expect(unreachableHostFields(["tcp://10.0.0.5:5432"], {})).toEqual([]);
    expect(unreachableHostFields(["tcp://10.0.0.5:{$credential.port}"], { port: "1" })).toEqual([]);
  });

  it("leaves an unrenderable entry to its own check", () => {
    expect(unreachableHostFields([HOST_PORT], { host: "10.1.2.3" })).toEqual([]);
  });
});
