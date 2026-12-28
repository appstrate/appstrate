// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, afterEach } from "bun:test";
import {
  DEFAULT_MAX_REDIRECTS,
  guardedFetch,
  guardedFetchChain,
  SsrfBlockedError,
} from "../src/guarded-fetch.ts";
import { isLoopbackHost } from "../src/ssrf.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Resolver that maps a host to fixed addresses. */
function resolverFor(map: Record<string, string[]>) {
  return async (host: string) => map[host] ?? ["203.0.113.10"]; // default public
}

describe("guardedFetch — SSRF", () => {
  it("blocks a public hostname that resolves to a private address (DNS rebind)", async () => {
    globalThis.fetch = (async () =>
      new Response("should not reach", { status: 200 })) as unknown as typeof fetch;
    await expect(
      guardedFetch("https://rebind.attacker.example/x", undefined, {
        resolve: resolverFor({ "rebind.attacker.example": ["169.254.169.254"] }),
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });

  it("blocks a literal loopback/link-local URL", async () => {
    globalThis.fetch = (async () =>
      new Response("nope", { status: 200 })) as unknown as typeof fetch;
    await expect(guardedFetch("http://127.0.0.1/x")).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(guardedFetch("http://169.254.169.254/latest/meta-data/")).rejects.toBeInstanceOf(
      SsrfBlockedError,
    );
  });

  it("rejects non-http(s) schemes", async () => {
    await expect(guardedFetch("file:///etc/passwd")).rejects.toBeInstanceOf(SsrfBlockedError);
  });

  it("allows a public host and pins the connection to the validated address", async () => {
    let seenHost: string | null = null;
    let seenTls: unknown;
    globalThis.fetch = (async (input: string | URL | Request, reqInit?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seenHost = new Headers(reqInit?.headers ?? {}).get("host");
      seenTls = (reqInit as { tls?: unknown } | undefined)?.tls;
      return new Response(`ok:${url}`, { status: 200 });
    }) as unknown as typeof fetch;
    const res = await guardedFetch("https://public.example/data", undefined, {
      resolve: resolverFor({ "public.example": ["203.0.113.5"] }),
    });
    expect(res.status).toBe(200);
    // The wire connection goes to the DNS-validated address (TOCTOU closed) …
    expect(await res.text()).toContain("203.0.113.5");
    // … while the logical hostname is preserved on the wire (Host) and in the
    // TLS handshake (SNI + certificate identity via serverName).
    expect(seenHost as string | null).toBe("public.example");
    expect(seenTls as { serverName?: string } | undefined).toEqual({
      serverName: "public.example",
    });
  });

  it("judges both layers with `blockedHost` instead of the blocklist, and still pins", async () => {
    const seen: Array<{ url: string; tls: unknown }> = [];
    globalThis.fetch = (async (input: string | URL | Request, reqInit?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seen.push({ url, tls: (reqInit as { tls?: unknown } | undefined)?.tls });
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const opts = (address: string) => ({
      resolve: resolverFor({ "internal.example": [address] }),
      blockedHost: isLoopbackHost,
    });

    expect((await guardedFetch("http://10.0.0.5/x", undefined, opts("10.0.0.5"))).status).toBe(200);
    const res = await guardedFetch("https://internal.example/x", undefined, opts("10.0.0.5"));
    expect(res.status).toBe(200);
    expect(seen).toEqual([
      { url: "http://10.0.0.5/x", tls: undefined },
      { url: "https://10.0.0.5/x", tls: { serverName: "internal.example" } },
    ]);

    await expect(guardedFetch("http://127.0.0.1/x", undefined, opts("10.0.0.5"))).rejects.toThrow(
      /blocked-literal/,
    );
    await expect(
      guardedFetch("https://internal.example/x", undefined, opts("127.0.0.1")),
    ).rejects.toThrow(/blocked-resolved/);
    expect(seen).toHaveLength(2);
  });

  it("does not pin when a fetchImpl transport seam is injected", async () => {
    let seenUrl = "";
    const fetchImpl = (async (input: string | URL | Request) => {
      seenUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const res = await guardedFetch("https://public.example/data", undefined, {
      fetchImpl,
      resolve: resolverFor({ "public.example": ["203.0.113.5"] }),
    });
    expect(res.status).toBe(200);
    expect(seenUrl).toContain("public.example");
  });

  it("does not pin when pinToResolvedAddress is false", async () => {
    let seenUrl = "";
    globalThis.fetch = (async (input: string | URL | Request) => {
      seenUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    await guardedFetch("https://public.example/data", undefined, {
      pinToResolvedAddress: false,
      resolve: resolverFor({ "public.example": ["203.0.113.5"] }),
    });
    expect(seenUrl).toContain("public.example");
  });

  it("re-pins each redirect hop to that hop's validated address", async () => {
    const seen: Array<{ url: string; host: string | null }> = [];
    globalThis.fetch = (async (input: string | URL | Request, reqInit?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seen.push({ url, host: new Headers(reqInit?.headers ?? {}).get("host") });
      if (seen.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://second.example/final" },
        });
      }
      return new Response("done", { status: 200 });
    }) as unknown as typeof fetch;

    await guardedFetch("https://first.example/start", undefined, {
      resolve: resolverFor({ "first.example": ["203.0.113.1"], "second.example": ["203.0.113.2"] }),
    });
    expect(seen[0]!.url).toContain("203.0.113.1");
    expect(seen[0]!.host).toBe("first.example");
    expect(seen[1]!.url).toContain("203.0.113.2");
    expect(seen[1]!.host).toBe("second.example");
  });

  it("re-checks each redirect hop and blocks a redirect to an internal host", async () => {
    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      if (call === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://rebind.internal.example/steal" },
        });
      }
      return new Response("leaked", { status: 200 });
    }) as unknown as typeof fetch;

    await expect(
      guardedFetch("https://public.example/start", undefined, {
        resolve: resolverFor({
          "public.example": ["203.0.113.5"],
          "rebind.internal.example": ["10.0.0.5"],
        }),
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(call).toBe(1); // second (leaking) fetch never happened
  });

  it("follows a redirect to another public host", async () => {
    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      if (call === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://second.example/final" },
        });
      }
      return new Response("final-body", { status: 200 });
    }) as unknown as typeof fetch;

    const res = await guardedFetch("https://first.example/start", undefined, {
      resolve: resolverFor({ "first.example": ["203.0.113.1"], "second.example": ["203.0.113.2"] }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("final-body");
  });

  it("drops Authorization/Cookie on a cross-origin redirect but keeps them same-origin", async () => {
    const seen: Array<{ auth: string | null }> = [];
    globalThis.fetch = (async (_input: string | URL | Request, reqInit?: RequestInit) => {
      const auth = new Headers(reqInit?.headers ?? {}).get("authorization");
      seen.push({ auth });
      if (seen.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://first.example/same" },
        });
      }
      if (seen.length === 2) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://other.example/final" },
        });
      }
      return new Response("done", { status: 200 });
    }) as unknown as typeof fetch;

    await guardedFetch(
      "https://first.example/start",
      { headers: { Authorization: "Bearer secret" } },
      {
        resolve: resolverFor({
          "first.example": ["203.0.113.1"],
          "other.example": ["203.0.113.2"],
        }),
      },
    );
    expect(seen[0]!.auth).toBe("Bearer secret"); // initial request
    expect(seen[1]!.auth).toBe("Bearer secret"); // same-origin hop keeps it
    expect(seen[2]!.auth).toBeNull(); // cross-origin hop dropped it
  });

  it("drops the request body (and content-type) on a cross-host 307 redirect", async () => {
    const seen: Array<{ body: unknown; contentType: string | null }> = [];
    globalThis.fetch = (async (_input: string | URL | Request, reqInit?: RequestInit) => {
      seen.push({
        body: reqInit?.body,
        contentType: new Headers(reqInit?.headers ?? {}).get("content-type"),
      });
      if (seen.length === 1) {
        return new Response(null, {
          status: 307,
          headers: { location: "https://other.example/token" },
        });
      }
      return new Response("done", { status: 200 });
    }) as unknown as typeof fetch;

    await guardedFetch(
      "https://first.example/token",
      {
        method: "POST",
        body: "client_secret=shh",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      },
      {
        resolve: resolverFor({
          "first.example": ["203.0.113.1"],
          "other.example": ["203.0.113.2"],
        }),
      },
    );
    expect(seen[0]!.body).toBe("client_secret=shh");
    expect(seen[1]!.body).toBeUndefined();
    expect(seen[1]!.contentType).toBeNull();
  });

  it("preserves the request body on a same-host http→https 307 upgrade", async () => {
    // A TLS-terminating reverse proxy in front of an (allowlisted) internal
    // IdP routinely 307-upgrades http→https on the same host — the host
    // boundary is what the secret-containment drop keys on, not the origin.
    const seen: Array<{ body: unknown }> = [];
    globalThis.fetch = (async (_input: string | URL | Request, reqInit?: RequestInit) => {
      seen.push({ body: reqInit?.body });
      if (seen.length === 1) {
        return new Response(null, {
          status: 307,
          headers: { location: "https://idp.example/token" },
        });
      }
      return new Response("done", { status: 200 });
    }) as unknown as typeof fetch;

    await guardedFetch(
      "http://idp.example/token",
      { method: "POST", body: "grant_type=refresh_token" },
      { resolve: resolverFor({ "idp.example": ["203.0.113.9"] }) },
    );
    expect(seen[1]!.body).toBe("grant_type=refresh_token");
  });

  it("drops the request body on a same-host https→http downgrade", async () => {
    // Same host, but the secret would be re-sent in cleartext — drop it.
    const seen: Array<{ body: unknown }> = [];
    globalThis.fetch = (async (_input: string | URL | Request, reqInit?: RequestInit) => {
      seen.push({ body: reqInit?.body });
      if (seen.length === 1) {
        return new Response(null, {
          status: 307,
          headers: { location: "http://idp.example/token" },
        });
      }
      return new Response("done", { status: 200 });
    }) as unknown as typeof fetch;

    await guardedFetch(
      "https://idp.example/token",
      { method: "POST", body: "client_secret=shh" },
      { resolve: resolverFor({ "idp.example": ["203.0.113.9"] }) },
    );
    expect(seen[1]!.body).toBeUndefined();
  });

  // WHATWG fetch (HTTP-redirect fetch step 11) / RFC 9110 §15.4.3: 301 and 302
  // downgrade POST → GET and nothing else. This clause used to read
  // `method !== "HEAD"`, so a 302'd PUT became a bodyless GET — a request the
  // caller never made. `@appstrate/afps-runtime`'s credential-proxy follower
  // always had the conformant rule, which is how the pair disagreed about one
  // response.
  it("preserves method + body on a 301/302 for every method except POST", async () => {
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      const seen: Array<{ method?: string; body: unknown }> = [];
      globalThis.fetch = (async (_input: string | URL | Request, reqInit?: RequestInit) => {
        seen.push({ method: reqInit?.method, body: reqInit?.body });
        if (seen.length === 1) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://same.example/moved" },
          });
        }
        return new Response("done", { status: 200 });
      }) as unknown as typeof fetch;

      await guardedFetch(
        "https://same.example/thing",
        { method, body: "payload" },
        { resolve: resolverFor({ "same.example": ["203.0.113.7"] }) },
      );
      expect(seen[1]!.method).toBe(method);
      expect(seen[1]!.body).toBe("payload");
    }
  });

  // Control for the case above: POST IS downgraded, so the assertion is about
  // the method and not about redirects being followed verbatim.
  it("downgrades POST → GET and drops the body on a 302", async () => {
    const seen: Array<{ method?: string; body: unknown }> = [];
    globalThis.fetch = (async (_input: string | URL | Request, reqInit?: RequestInit) => {
      seen.push({ method: reqInit?.method, body: reqInit?.body });
      if (seen.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://same.example/moved" },
        });
      }
      return new Response("done", { status: 200 });
    }) as unknown as typeof fetch;

    await guardedFetch(
      "https://same.example/thing",
      { method: "POST", body: "payload" },
      { resolve: resolverFor({ "same.example": ["203.0.113.7"] }) },
    );
    expect(seen[1]!.method).toBe("GET");
    expect(seen[1]!.body).toBeUndefined();
  });

  // The budget divergence this constant exists to end: it was `5` here and a
  // hard `10` in `@appstrate/afps-runtime`'s credential-proxy follower, two
  // numbers for one job with nothing holding them together.
  it("defaults to DEFAULT_MAX_REDIRECTS hops when the caller sets no budget", async () => {
    const run = async (chainLength: number) => {
      let n = 0;
      globalThis.fetch = (async () => {
        n += 1;
        return n <= chainLength
          ? new Response(null, {
              status: 302,
              headers: { location: `https://hop.example/${n}` },
            })
          : new Response("done", { status: 200 });
      }) as unknown as typeof fetch;
      return guardedFetch("https://hop.example/start", undefined, {
        resolve: resolverFor({ "hop.example": ["203.0.113.9"] }),
      });
    };

    // Exactly at the budget: still followed to the terminal response.
    expect((await run(DEFAULT_MAX_REDIRECTS)).status).toBe(200);
    // One hop past it: refused. Both halves, so the assertion cannot pass for a
    // budget of 0 or for one that never stops.
    await expect(run(DEFAULT_MAX_REDIRECTS + 1)).rejects.toBeInstanceOf(SsrfBlockedError);
  });

  // A `ReadableStream` body is single-use, and hop 0 consumes it. Any hop that
  // PRESERVES the body is therefore about to re-send a locked stream — the
  // runtime raises an opaque `TypeError: body already used` from inside
  // `fetch`, naming neither the stream nor the redirect.
  //
  // This is reachable in production: `apps/api/src/services/credential-proxy/core.ts`
  // forwards its caller's body straight through (setting `duplex: "half"` for
  // the stream case) and takes the default redirect budget. 307/308 have always
  // preserved method + body, so the shape predates the 301/302 conformance fix
  // — that fix only widened which statuses land on it.
  describe("a stream body cannot be replayed across a redirect", () => {
    /** One 3xx of the given status, then a terminal 200. */
    function redirectThenOk(status: number, location: string): RequestInit[] {
      const seen: RequestInit[] = [];
      let n = 0;
      globalThis.fetch = (async (_input: string | URL | Request, reqInit?: RequestInit) => {
        seen.push(reqInit ?? {});
        n += 1;
        return n === 1
          ? new Response(null, { status, headers: { location } })
          : new Response("done", { status: 200 });
      }) as unknown as typeof fetch;
      return seen;
    }

    function stream(text: string): ReadableStream<Uint8Array> {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        },
      });
    }

    // 307 (always preserved the body) and 302+PUT (preserved since the WHATWG
    // conformance fix) are the two ways in.
    for (const [status, method] of [
      [307, "POST"],
      [308, "PUT"],
      [302, "PUT"],
      [301, "PATCH"],
    ] as const) {
      it(`${status} + ${method} names the stream instead of failing in the transport`, async () => {
        redirectThenOk(status, "https://same.example/next");
        await expect(
          guardedFetch(
            "https://same.example/thing",
            { method, body: stream("payload") },
            { resolve: resolverFor({ "same.example": ["203.0.113.7"] }) },
          ),
        ).rejects.toThrow(/ReadableStream and was already consumed/);
      });
    }

    // Acceptance control 1 — a REPLAYABLE body on the very same hop still
    // follows through, so the guard is about the stream and not about "any
    // body on a body-preserving redirect".
    it("a string body on the same redirect is replayed and followed", async () => {
      const seen = redirectThenOk(307, "https://same.example/next");
      const res = await guardedFetch(
        "https://same.example/thing",
        { method: "POST", body: "payload" },
        { resolve: resolverFor({ "same.example": ["203.0.113.7"] }) },
      );
      expect(res.status).toBe(200);
      expect(seen).toHaveLength(2);
      expect(seen[1]!.method).toBe("POST");
      expect(seen[1]!.body).toBe("payload");
    });

    // Acceptance control 2 — a hop that DROPS the body never reaches the guard,
    // so a streaming POST through a 303/302 still completes.
    it("a redirect that downgrades to GET drops the stream and completes", async () => {
      for (const status of [302, 303] as const) {
        const seen = redirectThenOk(status, "https://same.example/next");
        const res = await guardedFetch(
          "https://same.example/thing",
          { method: "POST", body: stream("payload") },
          { resolve: resolverFor({ "same.example": ["203.0.113.7"] }) },
        );
        expect(res.status).toBe(200);
        expect(seen[1]!.method).toBe("GET");
        expect(seen[1]!.body).toBeUndefined();
      }
    });

    // Acceptance control 3 — no redirect at all: a streaming request is
    // untouched by any of this.
    it("a stream body with no redirect in the chain is sent as-is", async () => {
      const seen: RequestInit[] = [];
      globalThis.fetch = (async (_input: string | URL | Request, reqInit?: RequestInit) => {
        seen.push(reqInit ?? {});
        return new Response("done", { status: 200 });
      }) as unknown as typeof fetch;
      const body = stream("payload");
      const res = await guardedFetch(
        "https://same.example/thing",
        { method: "PUT", body },
        { resolve: resolverFor({ "same.example": ["203.0.113.7"] }) },
      );
      expect(res.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.body).toBe(body);
    });
  });

  it("stops after maxRedirects", async () => {
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://loop.example/next" },
      })) as unknown as typeof fetch;
    await expect(
      guardedFetch("https://loop.example/x", undefined, {
        maxRedirects: 2,
        resolve: resolverFor({ "loop.example": ["203.0.113.9"] }),
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });
});

describe("guardedFetch — caller hop contract (validateHop / sensitiveHeaders)", () => {
  class HopRejectedError extends Error {}

  /** validateHop that only admits URLs under https://api.vendor.example/v1/ */
  const allowV1Only = (url: URL) => {
    if (url.origin !== "https://api.vendor.example" || !url.pathname.startsWith("/v1/")) {
      throw new HopRejectedError(`off-allowlist hop: ${url.origin}${url.pathname}`);
    }
  };

  it("calls validateHop on hop 0 with the logical URL, before any fetch", async () => {
    const hops: Array<{ href: string; hop: number }> = [];
    let fetched = 0;
    globalThis.fetch = (async () => {
      fetched += 1;
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    await guardedFetch("https://api.vendor.example/v1/me#frag", undefined, {
      resolve: resolverFor({ "api.vendor.example": ["203.0.113.5"] }),
      validateHop: (url, hop) => {
        hops.push({ href: url.href, hop });
        allowV1Only(url);
      },
    });
    // Logical URL: fragment stripped, hostname NOT the pinned address.
    expect(hops).toEqual([{ href: "https://api.vendor.example/v1/me", hop: 0 }]);
    expect(fetched).toBe(1);

    // A hop-0 rejection aborts before ANY request goes out.
    fetched = 0;
    await expect(
      guardedFetch("https://evil.example/v1/me", undefined, {
        resolve: resolverFor({ "evil.example": ["203.0.113.6"] }),
        validateHop: allowV1Only,
      }),
    ).rejects.toBeInstanceOf(HopRejectedError);
    expect(fetched).toBe(0);
  });

  it("aborts on a cross-host redirect that leaves the allowlist", async () => {
    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      if (call === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://attacker.example/v1/steal" },
        });
      }
      return new Response("leaked", { status: 200 });
    }) as unknown as typeof fetch;

    await expect(
      guardedFetch(
        "https://api.vendor.example/v1/me",
        { headers: { "X-Api-Key": "sk-secret" } },
        {
          resolve: resolverFor({
            "api.vendor.example": ["203.0.113.5"],
            "attacker.example": ["203.0.113.66"],
          }),
          validateHop: allowV1Only,
          sensitiveHeaders: ["X-Api-Key"],
        },
      ),
    ).rejects.toBeInstanceOf(HopRejectedError);
    expect(call).toBe(1); // the off-allowlist hop was never fetched
  });

  it("returns the redirect unfollowed when returnRedirect accepts its hop, before validateHop or DNS", async () => {
    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      return new Response("see other", {
        status: 302,
        headers: { location: "https://blob.storage.example/logs?sig=s" },
      });
    }) as unknown as typeof fetch;
    const seen: Array<{ href: string; hop: number }> = [];
    const validated: number[] = [];
    const resolved: string[] = [];
    const { response, finalUrl, hops } = await guardedFetchChain(
      "https://api.vendor.example/v1/logs",
      undefined,
      {
        resolve: async (host) => {
          resolved.push(host);
          return ["203.0.113.5"];
        },
        validateHop: (_url, hop) => validated.push(hop),
        returnRedirect: (url, hop) => {
          seen.push({ href: url.href, hop });
          return true;
        },
      },
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://blob.storage.example/logs?sig=s");
    expect(await response.text()).toBe("see other");
    expect(finalUrl).toBe("https://api.vendor.example/v1/logs");
    expect(hops).toBe(0);
    expect(seen).toEqual([{ href: "https://blob.storage.example/logs?sig=s", hop: 1 }]);
    expect(validated).toEqual([0]);
    expect(resolved).toEqual(["api.vendor.example"]);
    expect(call).toBe(1);
  });

  it("tells returnRedirect the method each hop would be sent with", async () => {
    for (const [status, sent, next] of [
      [301, "POST", "GET"],
      [302, "PUT", "PUT"],
      [303, "DELETE", "GET"],
      [303, "HEAD", "HEAD"],
      [307, "POST", "POST"],
    ] as const) {
      globalThis.fetch = (async () =>
        new Response(null, {
          status,
          headers: { location: "/b" },
        })) as unknown as typeof fetch;
      const seen: string[] = [];
      await guardedFetch(
        "https://api.vendor.example/a",
        { method: sent },
        {
          resolve: resolverFor({ "api.vendor.example": ["203.0.113.5"] }),
          returnRedirect: (_url, _hop, method) => seen.push(method) > 0,
        },
      );
      expect(seen).toEqual([next]);
    }
  });

  it("aborts on a SAME-host redirect that walks off the allowlisted path", async () => {
    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      if (call === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "/internal/dump" }, // same origin, off-path
        });
      }
      return new Response("leaked", { status: 200 });
    }) as unknown as typeof fetch;

    await expect(
      guardedFetch("https://api.vendor.example/v1/me", undefined, {
        resolve: resolverFor({ "api.vendor.example": ["203.0.113.5"] }),
        validateHop: allowV1Only,
      }),
    ).rejects.toBeInstanceOf(HopRejectedError);
    expect(call).toBe(1);
  });

  it("runs validateHop on every hop with increasing indices when all hops conform", async () => {
    const hops: number[] = [];
    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      if (call === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://api.vendor.example/v1/other" },
        });
      }
      return new Response("done", { status: 200 });
    }) as unknown as typeof fetch;

    const res = await guardedFetch("https://api.vendor.example/v1/me", undefined, {
      resolve: resolverFor({ "api.vendor.example": ["203.0.113.5"] }),
      validateHop: (url, hop) => {
        hops.push(hop);
        allowV1Only(url);
      },
    });
    expect(res.status).toBe(200);
    expect(hops).toEqual([0, 1]);
  });

  it("strips caller-declared sensitive headers (X-Api-Key) on a cross-origin hop, keeps them same-origin, and still strips the builtin set", async () => {
    const seen: Array<{ apiKey: string | null; auth: string | null }> = [];
    globalThis.fetch = (async (_input: string | URL | Request, reqInit?: RequestInit) => {
      const h = new Headers(reqInit?.headers ?? {});
      seen.push({ apiKey: h.get("x-api-key"), auth: h.get("authorization") });
      if (seen.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://first.example/same-origin" },
        });
      }
      if (seen.length === 2) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://other.example/final" },
        });
      }
      return new Response("done", { status: 200 });
    }) as unknown as typeof fetch;

    await guardedFetch(
      "https://first.example/start",
      { headers: { "X-Api-Key": "sk-secret", Authorization: "Bearer tok" } },
      {
        resolve: resolverFor({
          "first.example": ["203.0.113.1"],
          "other.example": ["203.0.113.2"],
        }),
        sensitiveHeaders: ["X-Api-Key"], // case-insensitive union with builtins
      },
    );
    expect(seen[0]).toEqual({ apiKey: "sk-secret", auth: "Bearer tok" }); // initial
    expect(seen[1]).toEqual({ apiKey: "sk-secret", auth: "Bearer tok" }); // same-origin keeps both
    expect(seen[2]).toEqual({ apiKey: null, auth: null }); // cross-origin drops the union set
  });

  it("does NOT strip a custom header when sensitiveHeaders is absent (pre-existing default, callers must declare)", async () => {
    const seen: Array<string | null> = [];
    globalThis.fetch = (async (_input: string | URL | Request, reqInit?: RequestInit) => {
      seen.push(new Headers(reqInit?.headers ?? {}).get("x-api-key"));
      if (seen.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://other.example/final" },
        });
      }
      return new Response("done", { status: 200 });
    }) as unknown as typeof fetch;

    await guardedFetch(
      "https://first.example/start",
      { headers: { "X-Api-Key": "sk-visible" } },
      {
        resolve: resolverFor({
          "first.example": ["203.0.113.1"],
          "other.example": ["203.0.113.2"],
        }),
      },
    );
    expect(seen[1]).toBe("sk-visible");
  });

  it("drops the body on a same-host cross-origin (http→https) 307 hop when validateHop is present", async () => {
    // Without a hop contract the same-host upgrade keeps the body (see the
    // dedicated test above); with one, ANY origin change drops it.
    const seen: Array<{ body: unknown }> = [];
    globalThis.fetch = (async (_input: string | URL | Request, reqInit?: RequestInit) => {
      seen.push({ body: reqInit?.body });
      if (seen.length === 1) {
        return new Response(null, {
          status: 307,
          headers: { location: "https://idp.example/token" },
        });
      }
      return new Response("done", { status: 200 });
    }) as unknown as typeof fetch;

    await guardedFetch(
      "http://idp.example/token",
      { method: "POST", body: "client_secret=shh" },
      {
        resolve: resolverFor({ "idp.example": ["203.0.113.9"] }),
        validateHop: () => {}, // permissive contract — presence alone tightens body policy
      },
    );
    expect(seen[0]!.body).toBe("client_secret=shh");
    expect(seen[1]!.body).toBeUndefined();
  });
});

describe("guardedFetch — per-hop cookies", () => {
  const resolve = resolverFor({
    "first.example": ["203.0.113.1"],
    "other.example": ["203.0.113.2"],
  });

  /** Minimal origin-bucketed scope: records every call, composes `base; own-origin pairs`. */
  function recordingScope() {
    const jar = new Map<string, string[]>();
    const calls = { header: [] as Array<[string, string | null]>, capture: [] as string[] };
    return {
      calls,
      header(url: string, base: string | null) {
        calls.header.push([url, base]);
        const pairs = [base, ...(jar.get(new URL(url).origin) ?? [])].filter(Boolean);
        return pairs.length ? pairs.join("; ") : undefined;
      },
      capture(url: string, setCookies: string[]) {
        calls.capture.push(url);
        const origin = new URL(url).origin;
        jar.set(origin, [...(jar.get(origin) ?? []), ...setCookies.map((c) => c.split(";")[0]!)]);
      },
    };
  }

  /** Serves `responses` in order and records each request's logical URL and Cookie header. */
  function serve(responses: Response[]) {
    const seen: Array<{ cookie: string | null }> = [];
    const fetchImpl = (async (_input: string | URL | Request, reqInit?: RequestInit) => {
      seen.push({ cookie: new Headers(reqInit?.headers ?? {}).get("cookie") });
      return responses[seen.length - 1]!;
    }) as unknown as typeof fetch;
    return { seen, fetchImpl };
  }

  const redirect = (location: string, setCookie?: string) => {
    const headers = new Headers({ location });
    if (setCookie) headers.append("set-cookie", setCookie);
    return new Response(null, { status: 302, headers });
  };

  it("captures each hop's Set-Cookie and composes it onto the next hop", async () => {
    const { seen, fetchImpl } = serve([
      redirect("/cart", "sid=new; Path=/; HttpOnly"),
      new Response("ok", { status: 200, headers: { "set-cookie": "seen=1" } }),
    ]);
    const cookies = recordingScope();
    await guardedFetch(
      "https://first.example/cart/add",
      { method: "POST", body: "x", headers: { cookie: "sid=old" } },
      { resolve, fetchImpl, cookies },
    );
    expect(seen.map((s) => s.cookie)).toEqual(["sid=old", "sid=old; sid=new"]);
    expect(cookies.calls.capture).toEqual([
      "https://first.example/cart/add",
      "https://first.example/cart",
    ]);
    expect(cookies.calls.header.every(([, base]) => base === "sid=old")).toBe(true);
  });

  it("drops the caller's base for the rest of the chain once a cross-origin hop stripped it", async () => {
    const { seen, fetchImpl } = serve([
      redirect("https://other.example/sso", "a=1"),
      redirect("https://first.example/back", "b=2"),
      new Response("ok", { status: 200 }),
    ]);
    const cookies = recordingScope();
    await guardedFetch(
      "https://first.example/start",
      { headers: { cookie: "session=injected" } },
      { resolve, fetchImpl, cookies },
    );
    expect(cookies.calls.header.map(([, base]) => base)).toEqual(["session=injected", null, null]);
    // Back on the initial origin: its own captured cookie, never the stripped base.
    expect(seen.map((s) => s.cookie)).toEqual(["session=injected", null, "a=1"]);
  });

  it("leaves Cookie and Set-Cookie alone when no cookie state is passed", async () => {
    const { seen, fetchImpl } = serve([
      redirect("/next", "sid=new"),
      new Response("ok", { status: 200 }),
    ]);
    await guardedFetch(
      "https://first.example/start",
      { headers: { cookie: "sid=old" } },
      { resolve, fetchImpl },
    );
    expect(seen.map((s) => s.cookie)).toEqual(["sid=old", "sid=old"]);
  });
});

describe("guardedFetchChain — terminus, credential forwarding, single-hop", () => {
  const resolve = resolverFor({});
  /** Transport answering `responses` in order, recording each hop's URL and headers. */
  function serve(responses: Response[]) {
    const seen: Array<{ url: string; headers: Headers; body: unknown }> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      seen.push({ url, headers: new Headers(init?.headers), body: init?.body });
      return responses.shift() ?? new Response("ok");
    }) as unknown as typeof fetch;
    return { seen, fetchImpl };
  }
  const to = (location: string, status = 302) =>
    new Response(null, { status, headers: { location } });

  it("reports the logical terminal URL and the redirects followed", async () => {
    const { fetchImpl } = serve([to("https://second.example/b#x"), new Response("ok")]);
    const { response, finalUrl, hops } = await guardedFetchChain(
      "https://first.example/a",
      undefined,
      { resolve, fetchImpl },
    );
    expect(response.status).toBe(200);
    expect(finalUrl).toBe("https://second.example/b");
    expect(hops).toBe(1);
  });

  it("keeps credentials, Cookie and body on a cross-origin hop forwardCredentials authorizes", async () => {
    const { seen, fetchImpl } = serve([to("https://content.vendor.example/up", 307)]);
    await guardedFetchChain(
      "https://api.vendor.example/up",
      { method: "POST", body: "payload", headers: { authorization: "Bearer t", cookie: "s=1" } },
      {
        resolve,
        fetchImpl,
        validateHop: () => {},
        forwardCredentials: (url) => url.hostname.endsWith(".vendor.example"),
      },
    );
    expect(seen[1]!.headers.get("authorization")).toBe("Bearer t");
    expect(seen[1]!.headers.get("cookie")).toBe("s=1");
    expect(seen[1]!.body).toBe("payload");
  });

  it("strips credentials, Cookie and body on an https→http downgrade forwardCredentials admits", async () => {
    const { seen, fetchImpl } = serve([to("http://api.vendor.example/up", 307)]);
    await guardedFetchChain(
      "https://api.vendor.example/up",
      { method: "POST", body: "payload", headers: { authorization: "Bearer t", cookie: "s=1" } },
      { resolve, fetchImpl, forwardCredentials: () => true },
    );
    expect(seen[1]!.url).toBe("http://api.vendor.example/up");
    expect(seen[1]!.headers.get("authorization")).toBeNull();
    expect(seen[1]!.headers.get("cookie")).toBeNull();
    expect(seen[1]!.body).toBeUndefined();
  });

  it("strips them when forwardCredentials declines the hop", async () => {
    const { seen, fetchImpl } = serve([to("https://evil.example/")]);
    await guardedFetchChain(
      "https://api.vendor.example/",
      { headers: { authorization: "Bearer t" } },
      { resolve, fetchImpl, forwardCredentials: () => false },
    );
    expect(seen[1]!.headers.get("authorization")).toBeNull();
  });

  it("reports credentialsForwarded false for the rest of the chain once a hop stripped them", async () => {
    const auth = { headers: { authorization: "Bearer t" } };
    const kept = serve([to("https://first.example/b"), new Response("ok")]);
    const sameOrigin = await guardedFetchChain("https://first.example/a", auth, {
      resolve,
      fetchImpl: kept.fetchImpl,
    });
    expect(sameOrigin.credentialsForwarded).toBe(true);
    // A → B (strip) → back to A: the terminal answer still never saw the credential.
    const stripped = serve([
      to("https://second.example/b"),
      to("https://first.example/c"),
      new Response("ok"),
    ]);
    const roundTrip = await guardedFetchChain("https://first.example/a", auth, {
      resolve,
      fetchImpl: stripped.fetchImpl,
    });
    expect(roundTrip.finalUrl).toBe("https://first.example/c");
    expect(stripped.seen[2]!.headers.get("authorization")).toBeNull();
    expect(roundTrip.credentialsForwarded).toBe(false);
  });

  it("returns a redirect unfollowed when followRedirects is false", async () => {
    const { seen, fetchImpl } = serve([to("https://second.example/")]);
    const { response, hops } = await guardedFetchChain("https://first.example/", undefined, {
      resolve,
      fetchImpl,
      followRedirects: false,
    });
    expect(response.status).toBe(302);
    expect(hops).toBe(0);
    expect(seen).toHaveLength(1);
  });

  it("names the refused hop on SsrfBlockedError", async () => {
    const { fetchImpl } = serve([to("https://inside.example/")]);
    const err = await guardedFetchChain("https://first.example/", undefined, {
      resolve: resolverFor({ "inside.example": ["10.0.0.1"] }),
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SsrfBlockedError);
    expect((err as SsrfBlockedError).hop).toBe(1);
  });
});

describe("guardedFetchChain — a credential in the query", () => {
  const queryCredential = { name: "key", value: "s3/cr et" };
  const sent = "key=s3%2Fcr%20et";

  /** Follows `locations` in order; returns every URL requested and every URL a callback saw. */
  async function follow(
    start: string,
    locations: string[],
    opts: { forwardCredentials?: (url: URL) => boolean; pinned?: true } = {},
  ) {
    const requested: string[] = [];
    const seen: string[] = [];
    const transport = (async (url: string) => {
      requested.push(url);
      const location = locations[requested.length - 1];
      return location === undefined
        ? new Response("done")
        : new Response(null, { status: 302, headers: { location } });
    }) as unknown as typeof fetch;
    if (opts.pinned) globalThis.fetch = transport;
    const result = await guardedFetchChain(start, undefined, {
      resolve: resolverFor({}),
      queryCredential,
      ...(opts.pinned ? {} : { fetchImpl: transport }),
      validateHop: (url) => void seen.push(url.href),
      returnRedirect: (url) => {
        seen.push(url.href);
        return false;
      },
      forwardCredentials: (url) => {
        seen.push(url.href);
        return opts.forwardCredentials?.(url) ?? false;
      },
      cookies: {
        header: (url) => {
          seen.push(url);
          return undefined;
        },
        capture: (url) => void seen.push(url),
      },
    });
    return { requested, seen, result };
  }

  it("writes it on the request only, over the caller's own parameter", async () => {
    const start = "https://api.example/v1?key=mine&q=a+b%20c";
    const { requested, seen, result } = await follow(start, []);
    expect(requested).toEqual([`https://api.example/v1?q=a+b%20c&${sent}`]);
    expect(new Set(seen)).toEqual(new Set([start]));
    expect(result.finalUrl).toBe(start);
  });

  it("writes it on every same-origin hop and every hop the caller authorizes", async () => {
    const { requested, result } = await follow(
      "https://api.example/a",
      ["/b?page=2", "https://files.example/c"],
      { forwardCredentials: (url) => url.hostname === "files.example" },
    );
    expect(requested).toEqual([
      `https://api.example/a?${sent}`,
      `https://api.example/b?page=2&${sent}`,
      `https://files.example/c?${sent}`,
    ]);
    expect(result.credentialsForwarded).toBe(true);
  });

  it("drops it with the credential headers, and never writes it again", async () => {
    const { requested, result } = await follow("https://api.example/a", [
      "https://cdn.example/b",
      "https://api.example/c",
    ]);
    expect(requested).toEqual([
      `https://api.example/a?${sent}`,
      "https://cdn.example/b",
      "https://api.example/c",
    ]);
    expect(result.credentialsForwarded).toBe(false);
  });

  it("drops it on an https→http downgrade the caller would authorize", async () => {
    const { requested } = await follow("https://api.example/a", [`http://api.example/a?${sent}`], {
      forwardCredentials: () => true,
    });
    expect(requested).toEqual([
      `https://api.example/a?${sent}`,
      "http://api.example/a?key=REDACTED",
    ]);
  });

  it("masks an echoed pair in the next logical URL, wherever that hop goes", async () => {
    for (const next of ["https://api.example/b", "https://cdn.example/b"]) {
      const { requested, seen, result } = await follow("https://api.example/a", [
        `${next}?key=s3%2fcr+et&page=2`,
      ]);
      const masked = `${next}?key=REDACTED&page=2`;
      expect(requested[1]).toBe(next.includes("cdn") ? masked : `${next}?page=2&${sent}`);
      expect(result.finalUrl).toBe(masked);
      expect(seen.join()).not.toMatch(/s3/);
    }
  });

  it("masks a nested echo, wherever that hop goes", async () => {
    const back = encodeURIComponent(`https://api.example/a?${sent}`);
    const masked = "/?return_to=https%3A%2F%2Fapi.example%2Fa%3Fkey%3DREDACTED";
    for (const [origin, written] of [
      ["https://login.example", ""],
      ["https://api.example", `&${sent}`],
    ]) {
      const { requested, result } = await follow("https://api.example/a", [
        `${origin}/?return_to=${back}`,
      ]);
      expect(requested[1]).toBe(`${origin}${masked}${written}`);
      expect(result.finalUrl).toBe(`${origin}${masked}`);
    }
  });

  it("writes it on a pinned request, whose logical URL stays without it", async () => {
    const { requested, result } = await follow("https://api.example/a?q=1", ["/b"], {
      pinned: true,
    });
    expect(requested).toEqual([
      `https://203.0.113.10/a?q=1&${sent}`,
      `https://203.0.113.10/b?${sent}`,
    ]);
    expect(result.finalUrl).toBe("https://api.example/b");
  });
});
