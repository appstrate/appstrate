// SPDX-License-Identifier: Apache-2.0

/**
 * The run-mode entry point (`server.ts`) answers the `Host` a platform in a container sends: the
 * sidecar's own container name, which it derives from the `RUN_ID` it was started with. The entry
 * point binds a port at import, so it runs here as the process the image runs.
 */

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { join } from "node:path";
import { SIDECAR_AUTH_HEADER, sidecarContainerName } from "@appstrate/core/sidecar-types";

const TOKEN = "server-control-host-test-token";
const RUN_ID = "run_0123abcd";
const BOOT_TIMEOUT_MS = 15_000;

let sidecar: ReturnType<typeof Bun.spawn>;
let port: number;

/** A port free at the time of the call, for a process that takes its port from the environment. */
function freePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const free = probe.port;
  probe.stop(true);
  return free;
}

function get(path: string, host: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    headers: { Host: host, [SIDECAR_AUTH_HEADER]: TOKEN },
  });
}

beforeAll(async () => {
  port = freePort();
  sidecar = Bun.spawn(["bun", join(import.meta.dir, "../server.ts")], {
    // Its own environment, not this process's: the launch values below are all it reads.
    env: {
      PATH: process.env.PATH ?? "",
      PLATFORM_API_URL: "http://127.0.0.1:9",
      RUN_TOKEN: "run-token-never-leaves-the-platform",
      SIDECAR_AUTH_TOKEN: TOKEN,
      PORT: String(port),
      LISTEN_HOST: "127.0.0.1",
      RUN_ID,
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const up = await fetch(`http://127.0.0.1:${port}/health`).then(
      (res) => res.ok,
      () => false,
    );
    if (up) return;
    await Bun.sleep(50);
  }
  throw new Error(`the sidecar did not answer /health within ${BOOT_TIMEOUT_MS} ms`);
});

afterAll(async () => {
  sidecar.kill();
  await sidecar.exited;
});

describe("the run-mode sidecar's control port", () => {
  it("answers its own container name, the host a platform on its network calls", async () => {
    const host = `${sidecarContainerName(RUN_ID)}:${port}`;
    expect((await get("/health", host)).status).toBe(200);
    expect((await get("/integrations", host)).status).toBe(200);
  });

  it("refuses another run's container name and a foreign host", async () => {
    for (const host of [
      `${sidecarContainerName("run_other")}:${port}`,
      `evil.example.com:${port}`,
    ]) {
      expect((await get("/health", host)).status).toBe(403);
      expect((await get("/integrations", host)).status).toBe(403);
    }
  });
});
