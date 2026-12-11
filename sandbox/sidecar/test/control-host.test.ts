// SPDX-License-Identifier: Apache-2.0

/**
 * The `Host` the sidecar's control port answers, on every route: the two shapes a backend hands
 * out (the container name on a shared network, `127.0.0.1:<published port>` from the host), the
 * other names its callers use, and the refusal of any other host (DNS rebinding).
 */

import { describe, it, expect } from "bun:test";
import { SIDECAR_AUTH_HEADER, sidecarContainerName } from "@appstrate/core/sidecar-types";
import { createApp, type AppDeps } from "../app.ts";
import { hostnameOf, isControlHostAllowed } from "../control-host.ts";
import { modernMcpInit } from "./helpers/mcp-rpc.ts";

const TOKEN = "control-host-test-token";
const RUN_ID = "run_0123abcd";

function app(runId: string | undefined) {
  const deps: AppDeps = {
    config: {
      platformApiUrl: "http://mock:3000",
      runToken: "run-token-never-leaves-the-platform",
      sidecarAuthToken: TOKEN,
    },
    ...(runId !== undefined ? { runId } : {}),
  };
  return createApp(deps);
}

/** A request on each kind of route: the health probe, an authenticated route, `/mcp`. */
async function statuses(runId: string | undefined, host: string): Promise<number[]> {
  const a = app(runId);
  const auth = { [SIDECAR_AUTH_HEADER]: TOKEN, host };
  return Promise.all([
    Promise.resolve(a.request("/health", { headers: { host } })).then((r) => r.status),
    Promise.resolve(a.request("/integrations?wait_ms=0", { headers: auth })).then((r) => r.status),
    Promise.resolve(
      a.request(
        "/mcp",
        modernMcpInit({ method: "tools/list" }, { Host: host, [SIDECAR_AUTH_HEADER]: TOKEN }),
      ),
    ).then((r) => r.status),
  ]);
}

describe("control port Host check", () => {
  it("answers the container name a platform in a container is handed, on every route", async () => {
    // The name the docker backend gives the sidecar and hands out in its control URL.
    const host = `${sidecarContainerName(RUN_ID)}:8080`;
    expect(await statuses(RUN_ID, host)).toEqual([200, 200, 200]);
  });

  it("answers the loopback address a platform on the host is handed, on every route", async () => {
    expect(await statuses(RUN_ID, "127.0.0.1:49153")).toEqual([200, 200, 200]);
  });

  it("refuses a foreign host on every route, a rebinding name and a near miss of its own name", async () => {
    for (const host of [
      "evil.example.com:8080",
      `${sidecarContainerName(RUN_ID)}.evil.example.com:8080`,
      `${sidecarContainerName("run_other")}:8080`,
    ]) {
      expect(await statuses(RUN_ID, host)).toEqual([403, 403, 403]);
    }
  });

  it("refuses the container name when it does not know its run id (fails closed)", async () => {
    expect(await statuses(undefined, `${sidecarContainerName(RUN_ID)}:8080`)).toEqual([
      403, 403, 403,
    ]);
  });

  it("reads the hostname of every Host shape, case-insensitively", () => {
    expect(hostnameOf("Sidecar:8080")).toBe("sidecar");
    expect(hostnameOf("[::1]:8080")).toBe("::1");
    expect(hostnameOf("[::1]")).toBe("::1");
    expect(hostnameOf("10.0.0.2")).toBe("10.0.0.2");
    expect(isControlHostAllowed("::1", undefined)).toBe(true);
    expect(isControlHostAllowed("10.200.0.2", undefined)).toBe(true);
    expect(isControlHostAllowed("localhost", undefined)).toBe(true);
    expect(isControlHostAllowed("sidecar", undefined)).toBe(true);
    expect(isControlHostAllowed("notlocalhost", RUN_ID)).toBe(false);
  });
});
