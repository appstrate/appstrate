// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

import { describe, it, expect } from "bun:test";
import {
  runApiCall,
  type ApiCallCredentialSet,
  type ApiCallSequence,
} from "../../src/resolvers/api-call-sequence.ts";
import type { HttpDeliveryPlan } from "../../src/resolvers/http-delivery.ts";

describe("runApiCall — a call that substitutes a credential field", () => {
  it("scrubs the injected value too, which no field holds as such", async () => {
    const injected = Buffer.from("user:pa55w0rd").toString("base64");
    const delivery = {
      in: "header",
      name: "Authorization",
      prefix: "Basic ",
      value: injected,
      allowServerOverride: false,
    } as const;
    const outcome = await runApiCall({
      integrationId: "@acme/api",
      target: "https://api.acme.com/{{username}}",
      headers: {},
      body: null,
      declaredUris: ["https://api.acme.com/**"],
      credentials: {
        credentials: { username: "user", password: "pa55w0rd" },
        authorizedUris: ["https://api.acme.com/**"],
        allowAllUris: false,
        delivery,
      },
      attempt: ({ headers }) => ({ method: "GET", headers }),
      internalHost: () => false,
      resolveHost: async () => ["203.0.113.7"],
      fetchFn: (async () => {
        throw new Error(`refused Basic ${injected}`);
      }) as unknown as typeof fetch,
    });
    if (outcome.ok || outcome.stage !== "send") throw new Error("expected a transport failure");
    expect(outcome.failure.message).toStartWith("refused Basic ");
    expect(outcome.failure.message).not.toContain(injected);
  });
});

describe("runApiCall: a credential in a header", () => {
  const plan = (overrides: Partial<HttpDeliveryPlan> = {}): HttpDeliveryPlan => ({
    in: "header",
    name: "X-Api-Key",
    prefix: "",
    value: "server",
    allowServerOverride: false,
    ...overrides,
  });

  /** A call whose attempt sends `written`, headers its preparation did not see. */
  async function call(
    delivery: HttpDeliveryPlan | null,
    written: Record<string, string> = {},
    allowAllUris = false,
  ) {
    const sent: Headers[] = [];
    const outcome = await runApiCall({
      integrationId: "@acme/api",
      target: "https://api.acme.com/v1",
      headers: {},
      body: null,
      declaredUris: allowAllUris ? [] : ["https://api.acme.com/**"],
      credentials: {
        credentials: {},
        authorizedUris: allowAllUris ? [] : ["https://api.acme.com/**"],
        allowAllUris,
        delivery,
      },
      attempt: () => ({ method: "GET", headers: written }),
      internalHost: () => false,
      resolveHost: async () => ["203.0.113.7"],
      fetchFn: (async (_url: string, init: RequestInit) => {
        sent.push(new Headers(init.headers));
        return new Response("done");
      }) as unknown as typeof fetch,
    });
    return { outcome, sent };
  }

  it("writes it over the header the attempt gives, in any case", async () => {
    const { outcome, sent } = await call(plan(), { "x-api-key": "mine", Accept: "a/b" });
    expect(sent[0]!.get("x-api-key")).toBe("server");
    expect(sent[0]!.get("accept")).toBe("a/b");
    expect(outcome).toMatchObject({ ok: true, exchange: { injection: { kind: "inject" } } });
  });

  it("keeps an allowed override the attempt alone holds, and judges no credential on it", async () => {
    const delivery = plan({ allowServerOverride: true });
    const { outcome, sent } = await call(delivery, { "x-api-key": "mine" });
    expect(sent[0]!.get("x-api-key")).toBe("mine");
    expect(outcome).toMatchObject({
      ok: true,
      exchange: { injection: { kind: "caller_override" }, answered: null },
    });
  });

  it("refuses the call that injects one without an allowlist, and that call alone", async () => {
    const refused = await call(plan(), {}, true);
    expect(refused.outcome).toMatchObject({ ok: false, code: "credential_exfiltration_refused" });
    expect(refused.sent).toEqual([]);
    for (const delivery of [null, plan({ value: "" })]) {
      const { outcome } = await call(delivery, {}, true);
      expect(outcome).toMatchObject({ ok: true, exchange: { injection: { kind: "none" } } });
    }
  });

  it("refuses a value no header can carry, nothing sent, the value never named", async () => {
    const { outcome, sent } = await call(plan({ value: "s3cr\r\nX-Evil: 1" }));
    expect(sent).toEqual([]);
    expect(outcome).toMatchObject({
      ok: false,
      stage: "inject",
      dispatched: false,
      failure: { code: "credential_unusable" },
    });
    expect(shown((outcome as { error: unknown }).error)).not.toMatch(LEAK);
  });

  it.each([
    ["name", { "bad name": "x" }, "upstream_unreachable"],
    ["value", { "X-Own": "a\nb" }, "credential_unusable"],
  ])("fails the send, not the injection, on the attempt's own invalid %s", async (_, own, code) => {
    const { outcome, sent } = await call(plan(), own as Record<string, string>);
    expect(sent).toEqual([]);
    expect(outcome).toMatchObject({ ok: false, stage: "send", failure: { code } });
  });
});

const SECRET = "s3cr/et+K 9";
const SENT = "key=s3cr%2Fet%2BK%209";

const credentialSet = (
  value: string,
  overrides: Partial<ApiCallCredentialSet> = {},
): ApiCallCredentialSet => ({
  credentials: { api_key: value },
  authorizedUris: ["https://api.acme.com/**"],
  allowAllUris: false,
  delivery: { in: "query", name: "key", prefix: "", value, allowServerOverride: false },
  ...overrides,
});

/** A call whose credential goes in `?key=`, `answers` served in order. */
async function callWithQueryKey(
  answers: Array<Response | Error>,
  overrides: Partial<ApiCallSequence<ApiCallCredentialSet>> = {},
) {
  const requested: string[] = [];
  const credentials = overrides.credentials ?? credentialSet(SECRET);
  const outcome = await runApiCall({
    integrationId: "@acme/api",
    target: "https://api.acme.com/v1",
    headers: {},
    body: null,
    declaredUris: credentials.authorizedUris ?? [],
    credentials,
    attempt: ({ headers }) => ({ method: "GET", headers }),
    internalHost: () => false,
    resolveHost: async () => ["203.0.113.7"],
    fetchFn: (async (url: string) => {
      const answer = answers[requested.push(url) - 1];
      if (answer instanceof Error) throw answer;
      return answer ?? new Response("done");
    }) as unknown as typeof fetch,
    ...overrides,
  });
  return { outcome, requested };
}

const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });

/** Everything a log, a serializer or an inspector could show of `err`. */
const shown = (err: unknown): string => {
  const own = Object.fromEntries(
    Object.getOwnPropertyNames(err).map((k) => [k, String((err as Record<string, unknown>)[k])]),
  );
  return `${JSON.stringify(own)} ${Bun.inspect(err)}`;
};
const LEAK = /s3cr/i;

describe("runApiCall — a credential in the query", () => {
  it("matches authorized_uris without the parameter, an exact entry included", async () => {
    const url = "https://api.acme.com/v1/items";
    const { outcome, requested } = await callWithQueryKey([], {
      target: url,
      credentials: credentialSet(SECRET, { authorizedUris: [url] }),
    });
    expect(requested).toEqual([`${url}?${SENT}`]);
    expect(outcome).toMatchObject({ ok: true, exchange: { finalUrl: url } });
  });

  it("holds it to the allowlist's bound: a host-open one is refused, nothing sent", async () => {
    const { outcome, requested } = await callWithQueryKey([], {
      credentials: credentialSet(SECRET, { authorizedUris: ["https://**"] }),
    });
    expect(outcome).toMatchObject({ ok: false, code: "credential_exfiltration_refused" });
    expect(requested).toEqual([]);
  });

  it("drops it on a redirect that reaches a host past the wildcard's registrable domain", async () => {
    const { requested } = await callWithQueryKey(
      [redirect("https://sqs.us-east-1.amazonaws.com/q")],
      {
        target: "https://sts.amazonaws.com/v1",
        credentials: credentialSet(SECRET, { authorizedUris: ["https://*.amazonaws.com/**"] }),
      },
    );
    expect(requested).toEqual([
      `https://sts.amazonaws.com/v1?${SENT}`,
      "https://sqs.us-east-1.amazonaws.com/q",
    ]);
  });

  it("replays a 401 with the refreshed value, on every hop of the replay", async () => {
    const { outcome, requested } = await callWithQueryKey(
      [new Response("no", { status: 401 }), redirect("/v2")],
      { refresh: async () => credentialSet("fresh") },
    );
    expect(requested).toEqual([
      `https://api.acme.com/v1?${SENT}`,
      "https://api.acme.com/v1?key=fresh",
      "https://api.acme.com/v2?key=fresh",
    ]);
    expect(outcome).toMatchObject({ ok: true, exchange: { response: { status: 200 } } });
  });

  it("judges no credential on a 401 the caller's own allowed parameter got", async () => {
    let refreshed = false;
    const credentials = credentialSet(SECRET);
    const { outcome, requested } = await callWithQueryKey([new Response("no", { status: 401 })], {
      target: "https://api.acme.com/v1?key=mine",
      credentials: {
        ...credentials,
        delivery: { ...credentials.delivery!, allowServerOverride: true },
      },
      refresh: async () => {
        refreshed = true;
        return null;
      },
    });
    expect(requested).toEqual(["https://api.acme.com/v1?key=mine"]);
    expect(refreshed).toBe(false);
    expect(outcome).toMatchObject({ ok: true, exchange: { answered: null } });
  });

  it("masks its echo in every header, the rest and the body as sent", async () => {
    const answer = new Response(`see ?${SENT}`, {
      status: 200,
      headers: {
        "content-location": `/v1?${SENT}&page=1`,
        link: `<https://api.acme.com/v1?page=2&${SENT}>; rel="next"`,
        refresh: `5; url=/v1?${SENT}`,
        "www-authenticate": `Bearer resource_metadata="/m?${SENT}", scope="a b"`,
        "x-goog-upload-url": `https://api.acme.com/up?${SENT}&upload_id=1`,
        "x-request-id": "r-1",
      },
    });
    answer.headers.append("set-cookie", `back=/v1?${SENT}; Path=/`);
    answer.headers.append("set-cookie", "a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT");
    answer.headers.append("set-cookie", "b=2");
    const { outcome } = await callWithQueryKey([answer]);
    if (!outcome.ok) throw new Error("expected an answer");
    const { response } = outcome.exchange;
    expect(response.headers.get("content-location")).toBe("/v1?key=REDACTED&page=1");
    expect(response.headers.get("link")).toBe(
      '<https://api.acme.com/v1?page=2&key=REDACTED>; rel="next"',
    );
    expect(response.headers.get("refresh")).toBe("5; url=/v1?key=REDACTED");
    expect(response.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="/m?key=REDACTED", scope="a b"',
    );
    expect(response.headers.get("x-goog-upload-url")).toBe(
      "https://api.acme.com/up?key=REDACTED&upload_id=1",
    );
    expect(response.headers.get("x-request-id")).toBe("r-1");
    expect(response.headers.getSetCookie()).toEqual([
      "back=/v1?key=REDACTED; Path=/",
      "a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT",
      "b=2",
    ]);
    expect(await response.text()).toBe(`see ?${SENT}`);
  });

  it("calls a masked Link again with the credential, the caller's own value allowed or not", async () => {
    for (const allowServerOverride of [false, true]) {
      const credentials = credentialSet(SECRET, {
        delivery: { in: "query", name: "key", prefix: "", value: SECRET, allowServerOverride },
      });
      const link = `<https://api.acme.com/v1?page=2&${SENT}>; rel="next"`;
      const first = await callWithQueryKey([new Response("1", { headers: { link } })], {
        credentials,
      });
      if (!first.outcome.ok) throw new Error("expected an answer");
      const next = /<([^>]+)>/.exec(first.outcome.exchange.response.headers.get("link")!)![1]!;
      expect(next).toBe("https://api.acme.com/v1?page=2&key=REDACTED");
      const second = await callWithQueryKey([], { credentials, target: next });
      expect(second.requested).toEqual([`https://api.acme.com/v1?page=2&${SENT}`]);
    }
  });

  it("masks an echo nested in the final URL of a followed redirect", async () => {
    const back = encodeURIComponent(`https://api.acme.com/v1?key=${encodeURIComponent(SECRET)}`);
    const { outcome } = await callWithQueryKey([redirect(`/login?return_to=${back}`)]);
    if (!outcome.ok) throw new Error("expected an answer");
    expect(outcome.exchange.finalUrl).toBe(
      "https://api.acme.com/login?return_to=https%3A%2F%2Fapi.acme.com%2Fv1%3Fkey%3DREDACTED",
    );
  });

  it("hands back a redirect off the allowlist, unfollowed, its Location masked", async () => {
    const nested = encodeURIComponent(encodeURIComponent(`/v1?${SENT}`));
    const { outcome, requested } = await callWithQueryKey([
      redirect(`https://login.other.net/?${SENT}&next=${nested}`, 307),
    ]);
    expect(requested).toHaveLength(1);
    if (!outcome.ok) throw new Error("expected an answer");
    const { response, finalUrl } = outcome.exchange;
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://login.other.net/?key=REDACTED&next=%252Fv1%253Fkey%253DREDACTED",
    );
    expect(finalUrl).toBe("https://api.acme.com/v1");
  });

  it("still refuses that redirect to a call that substitutes a field, naming no value", async () => {
    const { outcome } = await callWithQueryKey([redirect(`https://other.net/?${SENT}`)], {
      headers: { "X-Key": "{{api_key}}" },
    });
    if (outcome.ok || outcome.stage !== "send") throw new Error("expected a refusal");
    expect(outcome.failure).toMatchObject({ code: "unauthorized_target", redirect: true });
    expect(shown(outcome.error)).not.toMatch(LEAK);
  });

  it("refuses a target that does not parse, the caller's own value allowed or not", async () => {
    for (const allowServerOverride of [false, true]) {
      const { outcome, requested } = await callWithQueryKey([], {
        target: "https://[bad/v1?key=mine",
        credentials: credentialSet(SECRET, {
          delivery: { in: "query", name: "key", prefix: "", value: SECRET, allowServerOverride },
        }),
      });
      expect(requested).toEqual([]);
      expect(outcome).toMatchObject({
        ok: false,
        stage: "send",
        failure: { code: "blocked_target", message: "Invalid target URL" },
      });
    }
  });

  it("sends a value no header could carry", async () => {
    const { requested } = await callWithQueryKey([], { credentials: credentialSet("a\r\nb€") });
    expect(requested).toEqual(["https://api.acme.com/v1?key=a%0D%0Ab%E2%82%AC"]);
  });

  it("scrubs it from a transport error that quotes the URL, the pair or the value", async () => {
    const url = `https://api.acme.com/v1?${SENT}`;
    const thrown = Object.assign(new Error(`cannot open ${url} (${SENT}) with ${SECRET}`), {
      code: "ConnectionRefused",
      path: url,
    });
    const { outcome } = await callWithQueryKey([thrown]);
    if (outcome.ok || outcome.stage !== "send") throw new Error("expected a transport failure");
    expect(outcome.failure).toMatchObject({
      code: "upstream_unreachable",
      systemCode: "ConnectionRefused",
    });
    expect(outcome.failure.message).toContain("api.acme.com");
    expect(shown(outcome.error)).not.toMatch(LEAK);
  });

  describe("over Bun's own transport", () => {
    it("relays an answer whose status is no HTTP status as a 502", async () => {
      const server = Bun.listen<undefined>({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
          data: (socket) =>
            void socket.end("HTTP/1.1 999 Denied\r\nX-Why: bot\r\nContent-Length: 2\r\n\r\nno"),
        },
      });
      const origin = `http://127.0.0.1:${server.port}`;
      try {
        const { outcome } = await callWithQueryKey([], {
          target: `${origin}/v1`,
          credentials: credentialSet(SECRET, { authorizedUris: [`${origin}/**`] }),
          internalHost: () => true,
          fetchFn: undefined,
        });
        if (!outcome.ok) throw new Error("expected an answer");
        const { response, receivedStatus } = outcome.exchange;
        expect(response.status).toBe(502);
        expect(receivedStatus).toBe(999);
        expect(response.headers.get("x-why")).toBe("bot");
        expect(await response.text()).toBe("no");
      } finally {
        server.stop(true);
      }
    });

    /** An upstream that resets the connection, after its headers when `answered`. */
    async function reset(answered: boolean) {
      const server = Bun.listen<undefined>({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
          data(socket) {
            if (answered) socket.write("HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\npart");
            setTimeout(() => socket.terminate(), 20);
          },
        },
      });
      const origin = `http://127.0.0.1:${server.port}`;
      try {
        const { outcome } = await callWithQueryKey([], {
          target: `${origin}/v1`,
          credentials: credentialSet(SECRET, { authorizedUris: [`${origin}/**`] }),
          internalHost: () => true,
          fetchFn: undefined,
        });
        if (!answered) {
          if (outcome.ok || outcome.stage !== "send") throw new Error("expected a failure");
          return outcome.error;
        }
        if (!outcome.ok) throw new Error("expected an answer");
        expect(outcome.exchange.response.url).not.toMatch(LEAK);
        return await outcome.exchange.response.text().then(
          () => null,
          (err: unknown) => err,
        );
      } finally {
        server.stop(true);
      }
    }

    it.each([
      ["a connection reset", false],
      ["a body cut after its headers", true],
    ])("throws nothing that holds it on %s", async (_label, answered) => {
      const err = await reset(answered);
      expect(err).toBeInstanceOf(Error);
      expect(shown(err)).not.toMatch(LEAK);
    });
  });
});
