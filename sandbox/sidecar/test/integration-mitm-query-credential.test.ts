// SPDX-License-Identifier: Apache-2.0

/**
 * A credential the MITM listener delivers as a query parameter: on the request it sends, and in
 * nothing it judges, relays, journals or emits. `handleInnerRequest` is driven directly.
 */

import { describe, it, expect } from "bun:test";
import type { HttpDeliveryPlan } from "@appstrate/connect/integration-credentials";
import type { DispatchedCall } from "../call-reporter.ts";
import {
  handleInnerRequest,
  type MitmCredentialSource,
  type MitmListenerEvent,
} from "../integration-mitm-listener.ts";

const KEY = "m1tm/k+y";
const SENT = "key=m1tm%2Fk%2By";
const EXACT = "https://api.maps.test/geocode";

const plan = (overrides: Partial<HttpDeliveryPlan> = {}): HttpDeliveryPlan => ({
  in: "query",
  name: "key",
  prefix: "",
  value: KEY,
  allowServerOverride: false,
  ...overrides,
});

/** Sends `path` through the listener's inner handler, `answers` served in order. */
async function send(
  opts: {
    path?: string;
    plans?: HttpDeliveryPlan[];
    authorizedUris?: string[];
    answers?: Array<Response | Error>;
    fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
  } = {},
) {
  const { path = "/geocode", plans = [plan()], authorizedUris = [EXACT], answers = [] } = opts;
  let held = 0;
  const source: MitmCredentialSource = {
    current: () => ({
      auths: [{ authKey: "maps", authType: "api_key", authorizedUris }],
      credentialRevision: `r${held}`,
    }),
    deliveryPlans: () => ({ maps: plans[held]! }),
    refreshOnUnauthorized: async () => {
      if (held + 1 >= plans.length) return false;
      held += 1;
      return true;
    },
  };
  const judged: string[] = [];
  const sent: Array<{ url: string; headers: Headers }> = [];
  const events: MitmListenerEvent[] = [];
  const journaled: DispatchedCall[] = [];
  const response = await handleInnerRequest(
    new Request(`https://127.0.0.1${path}`, { headers: { key: "header", authorization: "x" } }),
    "api.maps.test",
    source,
    async (url, init) => {
      const answer = answers[sent.push({ url, headers: new Headers(init?.headers) }) - 1];
      if (answer instanceof Error) throw answer;
      return answer ?? (await opts.fetchFn?.(url, init)) ?? new Response("ok");
    },
    1024,
    (event) => events.push(event),
    {
      allowsUrl: (url) => {
        judged.push(url);
        return true;
      },
    },
    (call) => journaled.push(call),
  );
  expect(JSON.stringify([events, journaled, judged])).not.toMatch(/m1tm/);
  return { response, sent, events, journaled, judged };
}

describe("MITM listener — a credential in the query", () => {
  it("sends it to an exact authorized_uris entry, judged without it", async () => {
    const { sent, judged, events, journaled } = await send();
    expect(sent.map((s) => s.url)).toEqual([`${EXACT}?${SENT}`]);
    expect(judged).toEqual([EXACT]);
    expect(sent[0]!.headers.get("key")).toBe("header");
    expect(sent[0]!.headers.get("authorization")).toBeNull();
    expect(events).toContainEqual(
      expect.objectContaining({ kind: "request-forwarded", credentialInjected: true }),
    );
    expect(journaled).toMatchObject([{ outcome: "200", credential: { revision: "r0" } }]);
  });

  it("replaces the caller's own parameter, unless allow_server_override lets it win", async () => {
    const path = "/geocode?key=mine&q=a+b";
    const authorizedUris = ["https://api.maps.test/**"];
    const strict = await send({ path, authorizedUris });
    expect(strict.sent[0]!.url).toBe(`${EXACT}?q=a+b&${SENT}`);
    const open = await send({
      path,
      authorizedUris,
      plans: [plan({ allowServerOverride: true })],
      answers: [new Response("no", { status: 401 })],
    });
    expect(open.sent.map((s) => s.url)).toEqual([`${EXACT}?key=mine&q=a+b`]);
    expect(open.journaled).toMatchObject([{ outcome: "401", credential: null }]);
  });

  it("replays a 401 with the refreshed value", async () => {
    const { response, sent, journaled } = await send({
      plans: [plan(), plan({ value: "fresh" })],
      answers: [new Response("no", { status: 401 })],
    });
    expect(response.status).toBe(200);
    expect(sent.map((s) => s.url)).toEqual([`${EXACT}?${SENT}`, `${EXACT}?key=fresh`]);
    expect(journaled).toMatchObject([{ outcome: "200", credential: { revision: "r1" } }]);
  });

  it("refuses to inject it under an allowlist that leaves the host open", async () => {
    const { response, sent } = await send({ authorizedUris: ["https://**"] });
    expect(response.status).toBe(403);
    expect(sent).toEqual([]);
  });

  it("relays the answer with its echo masked in every header", async () => {
    const headers = new Headers({
      location: `/next?${SENT}&page=2`,
      link: `<${EXACT}?${SENT}>; rel="self"`,
      "www-authenticate": `Bearer resource_metadata="${EXACT}?${SENT}"`,
      "x-request-id": "r",
    });
    headers.append("set-cookie", "a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT");
    headers.append("set-cookie", "b=2");
    const { response } = await send({ answers: [new Response("moved", { status: 302, headers })] });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/next?key=REDACTED&page=2");
    expect(response.headers.get("link")).toBe(`<${EXACT}?key=REDACTED>; rel="self"`);
    expect(response.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${EXACT}?key=REDACTED"`,
    );
    expect(response.headers.get("x-request-id")).toBe("r");
    expect(response.headers.getSetCookie()).toHaveLength(2);
    expect(await response.text()).toBe("moved");
  });

  it("sends a followed masked redirect with the credential, even when an override is allowed", async () => {
    const authorizedUris = ["https://api.maps.test/**"];
    const plans = [plan({ allowServerOverride: true })];
    const { response } = await send({
      plans,
      authorizedUris,
      answers: [new Response(null, { status: 301, headers: { location: `/geocode/?${SENT}` } })],
    });
    const path = response.headers.get("location")!;
    expect(path).toBe("/geocode/?key=REDACTED");
    const { sent } = await send({ path, plans, authorizedUris });
    expect(sent.map((s) => s.url)).toEqual([`${EXACT}/?${SENT}`]);
  });

  it.each(["header", "query"] as const)(
    "relays an answer whose status is no HTTP status as a 502, the credential in the %s",
    async (placement) => {
      const upstream = Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
          data: (socket) =>
            void socket.end("HTTP/1.1 999 Denied\r\nX-Why: bot\r\nContent-Length: 2\r\n\r\nno"),
        },
      });
      try {
        const { response, journaled } = await send({
          plans: [plan({ in: placement, value: "m1tm" })],
          fetchFn: () => fetch(`http://127.0.0.1:${upstream.port}/`),
        });
        expect(response.status).toBe(502);
        expect(response.headers.get("x-why")).toBe("bot");
        expect(await response.text()).toBe("no");
        expect(journaled).toMatchObject([{ outcome: placement === "header" ? "999" : "502" }]);
      } finally {
        upstream.stop(true);
      }
    },
  );

  it("masks the refreshed value on the replay's answer", async () => {
    const { response } = await send({
      plans: [plan(), plan({ value: "fresh" })],
      answers: [
        new Response("no", { status: 401 }),
        new Response(null, { status: 302, headers: { location: "/next?key=fresh" } }),
      ],
    });
    expect(response.headers.get("location")).toBe("/next?key=REDACTED");
  });

  it("refuses a value percent-encoding cannot write, on the first attempt and the replay", async () => {
    const reason = 'Query parameter "key" cannot be percent-encoded';
    const lone = plan({ value: "m1tm\ud800" });
    const first = await send({ plans: [lone] });
    expect(first.response.status).toBe(403);
    expect(await first.response.text()).toBe(`MITM listener: ${reason}`);
    expect(first.sent).toEqual([]);
    expect(first.events).toEqual([{ kind: "request-refused", url: EXACT, reason }]);

    const replay = await send({
      plans: [plan(), lone],
      answers: [new Response("no", { status: 401 })],
    });
    expect(replay.response.status).toBe(401);
    expect(replay.sent).toHaveLength(1);
    expect(replay.events).toContainEqual({ kind: "request-refused", url: EXACT, reason });
  });

  it("answers a transport error without it", async () => {
    const url = `${EXACT}?${SENT}`;
    const { response, journaled } = await send({
      answers: [Object.assign(new Error(`failed ${url}`), { code: "ECONNRESET", path: url })],
    });
    expect(response.status).toBe(502);
    expect(await response.text()).toBe("MITM listener: upstream request failed");
    expect(journaled).toMatchObject([{ outcome: "upstream_unreachable" }]);
  });

  it("fails a body cut mid-stream with an error that holds it nowhere", async () => {
    const upstream = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket) {
          socket.write("HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\npart");
          setTimeout(() => socket.terminate(), 20);
        },
      },
    });
    try {
      const { response } = await send({
        fetchFn: (url) =>
          fetch(url.replace("https://api.maps.test", `http://127.0.0.1:${upstream.port}`)),
      });
      const err = await response.text().then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect(Bun.inspect(err)).not.toMatch(/m1tm/);
      expect(Object.values(Object.getOwnPropertyDescriptors(err)).join()).not.toMatch(/m1tm/);
      expect((err as { path?: unknown }).path).toBeUndefined();
    } finally {
      upstream.stop(true);
    }
  });
});
