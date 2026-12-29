// SPDX-License-Identifier: Apache-2.0

/**
 * The CONNECT tunnel the local integrations share. Each package carries its own
 * copy of `proxy-connect.ts`: a fix made in one of them only would leave the
 * other reaching its target another way.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { createServer, type AddressInfo, type Server } from "node:net";
import { join } from "node:path";
import { connectRefusal, type ProxyRefusal } from "../../sandbox/sidecar/connect-tunnel.ts";

const SOURCES = join(import.meta.dir, "../system-packages");
const copies = [...new Bun.Glob("*/server/proxy-connect.ts").scanSync(SOURCES)].sort();
const { dial } = await import(join(SOURCES, copies[0]!));

describe("proxy-connect.ts", () => {
  let proxy: Server | undefined;
  afterEach(() => proxy?.close());

  it("is the same file in every system package that has one", async () => {
    expect(copies.length).toBeGreaterThan(1);
    const texts = await Promise.all(copies.map((copy) => Bun.file(join(SOURCES, copy)).text()));
    for (const [i, text] of texts.entries()) {
      expect({ copy: copies[i], text }).toEqual({ copy: copies[i], text: texts[0]! });
    }
  });

  // The sidecar answers 403 to all of them: only `Proxy-Status` tells a mistyped name apart.
  it.each<[ProxyRefusal, string]>([
    ["dns_error", "db.example.com does not resolve to an address"],
    [
      "destination_ip_prohibited",
      "db.example.com is, or resolves to, an internal address, which this sandbox does not reach",
    ],
    ["http_request_denied", "CONNECT refused by proxy: HTTP/1.1 403 Forbidden"],
  ])("says why the sidecar refused the target: %s", async (refusal, message) => {
    proxy = createServer(
      (socket) => void socket.once("data", () => socket.end(connectRefusal(refusal))),
    );
    await new Promise<void>((resolve) => proxy!.listen(0, "127.0.0.1", resolve));
    const { port } = proxy.address() as AddressInfo;
    const dialled = dial(`http://127.0.0.1:${port}`, "db.example.com", 5432);
    expect(await dialled.catch((err: Error) => err.message)).toBe(message);
  });

  it("hangs up on a silent proxy when the caller gives up", async () => {
    const closed = Promise.withResolvers<void>();
    proxy = createServer((socket) => {
      socket.resume();
      socket.once("close", () => closed.resolve());
    });
    await new Promise<void>((resolve) => proxy!.listen(0, "127.0.0.1", resolve));
    const { port } = proxy.address() as AddressInfo;
    const signal = AbortSignal.timeout(100);
    const dialled = dial(`http://127.0.0.1:${port}`, "db.example.com", 5432, signal);
    expect(await dialled.catch((err: Error) => err.message)).toBe(
      "CONNECT tunnel closed by the proxy without a response",
    );
    await closed.promise;
  });
});
