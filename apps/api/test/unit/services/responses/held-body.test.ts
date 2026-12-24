// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { holdBody } from "../../../../src/services/responses/held-body.ts";

const decoder = new TextDecoder();

function open(keepAliveMs = 5) {
  let gone = 0;
  const body = holdBody({ keepAlive: "~", onGone: () => (gone += 1), keepAliveMs });
  /** Waits for the client to be taken for gone: how late a timer fires is the machine's to say. */
  const left = async () => {
    const deadline = Date.now() + 2_000;
    while (gone === 0 && Date.now() < deadline) await Bun.sleep(5);
    return gone;
  };
  return { body, gone: () => gone, left };
}

describe("the body held open for a run", () => {
  it("fills its silences until it is closed", async () => {
    const { body, gone } = open();
    const chunks = body.readable.getReader();
    body.write("a");
    let text = "";
    while (!text.endsWith("~")) text += decoder.decode((await chunks.read()).value);
    body.write("b");
    body.close();
    body.write("after");
    for (let next = await chunks.read(); !next.done; next = await chunks.read()) {
      text += decoder.decode(next.value);
    }
    expect(text).toMatch(/^a~+b$/);
    expect(gone()).toBe(0);
  });

  it("reaches a client over a socket, whose departure it reports once", async () => {
    const { body, gone, left } = open();
    const server = Bun.serve({ port: 0, fetch: () => new Response(body.readable) });
    try {
      const leaving = new AbortController();
      const response = await fetch(server.url, { signal: leaving.signal });
      const reader = response.body!.getReader();
      expect(decoder.decode((await reader.read()).value)).toStartWith("~");
      leaving.abort();
      expect(await left()).toBe(1);
      body.write("after");
      await Bun.sleep(20);
      expect(gone()).toBe(1);
    } finally {
      await server.stop(true);
    }
  });

  it("holds its writer back while the client reads nothing, and lets it go on after", async () => {
    const { body } = open(1_000);
    for (let i = 0; i < 100; i++) body.write("x");
    let drained = false;
    const waiting = body.drained().then(() => (drained = true));
    await Bun.sleep(10);
    expect(drained).toBe(false);
    await body.readable.getReader().read();
    await waiting;
    expect(drained).toBe(true);
  });

  it("gives up on a client that lets too much pile up", async () => {
    const { body, gone } = open(1_000);
    for (let i = 0; i < 2_001; i++) body.write("x");
    expect(gone()).toBe(1);
    // A writer waiting for it is let go.
    await body.drained();
  });

  it("gives up on a client that stops reading", async () => {
    const { body, left } = open();
    body.write("x");
    expect(await left()).toBe(1);
    expect(await new Response(body.readable).text().catch(() => "cut")).toBe("cut");
  });
});
