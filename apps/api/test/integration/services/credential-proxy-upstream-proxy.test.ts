// SPDX-License-Identifier: Apache-2.0

/**
 * `proxyCall()` through the instance's egress proxy (`PROXY_URL`, #2666), on the real transport:
 * a witness proxy that requires `Proxy-Authorization` and a target that counts its connections, so
 * a direct fallback cannot go unseen.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { UpstreamProxy } from "@appstrate/afps-shared/upstream-proxy";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { withEnv } from "../../helpers/env.ts";
import { proxyCall, ProxyCallError } from "../../../src/services/credential-proxy/core.ts";
import {
  localIntegrationManifest,
  httpHeaderDelivery,
} from "../../helpers/integration-manifests.ts";
import {
  seedProxyIntegration,
  seedProxyConnection,
} from "../../helpers/credential-proxy-fixtures.ts";
import {
  WITNESS_AUTHORIZATION,
  WITNESS_PASSWORD,
  closedPort,
  startRecordingTarget,
  startWitnessProxy,
  upstreamAt,
  type RecordingTarget,
} from "../../../../../sandbox/sidecar/test/helpers/witness-proxy.ts";

const PACKAGE_ID = "@cpupstreamorg/api";
const TOKEN = "tok-upstream-123";

describe("proxyCall — through the instance egress proxy (PROXY_URL)", () => {
  let ctx: TestContext;
  const closers: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "cpupstreamorg" });
  });
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
  });

  /** A target on loopback, declared by the integration (`scheme` is the one its URIs name). */
  async function target(scheme = "http"): Promise<RecordingTarget> {
    const t = await startRecordingTarget();
    closers.push(t.close);
    await seedProxyIntegration(
      ctx,
      localIntegrationManifest({
        name: PACKAGE_ID,
        displayName: "API",
        description: "An API behind the egress proxy",
        auths: {
          api: {
            type: "api_key",
            authorizedUris: [`${scheme}://127.0.0.1:${t.port}/**`],
            delivery: httpHeaderDelivery({
              name: "Authorization",
              prefix: "Bearer ",
              field: "api_key",
            }),
          },
        },
      }),
    );
    await seedProxyConnection(ctx, PACKAGE_ID, "api", { api_key: TOKEN });
    return t;
  }

  /** The call on the real transport, loopback allowed as an operator would list it. */
  function callVia(upstreamProxy: UpstreamProxy, t: RecordingTarget, scheme = "http") {
    return withEnv({ EGRESS_ALLOW_INTERNAL_HOSTS: "127.0.0.1" }, () =>
      proxyCall({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        actor: { type: "user", id: ctx.user.id },
        reach: "own",
        integrationId: PACKAGE_ID,
        method: "GET",
        target: `${scheme}://127.0.0.1:${t.port}/x`,
        headers: {},
        upstreamProxy,
      }),
    );
  }

  async function refusal(call: Promise<unknown>): Promise<ProxyCallError> {
    const error = await call.then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(ProxyCallError);
    return error as ProxyCallError;
  }

  it("sends the call through the proxy, with its credentials as a header, once", async () => {
    const t = await target();
    const w = await startWitnessProxy();
    closers.push(w.close);

    const res = await callVia(upstreamAt(w.url), t);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-via-witness")).toBe("1");
    expect(await new Response(res.body).text()).toBe("target:/x");
    expect(w.requests).toEqual([
      {
        kind: "http",
        target: `http://127.0.0.1:${t.port}/x`,
        proxyAuthorization: WITNESS_AUTHORIZATION,
      },
    ]);
    expect(t.hits).toEqual(["/x"]);
  });

  it("tunnels an https target (CONNECT) through the proxy, with its credentials", async () => {
    const t = await target("https");
    const w = await startWitnessProxy();
    closers.push(w.close);

    // The target speaks no TLS: the call fails after the tunnel, which is all this pins.
    await refusal(callVia(upstreamAt(w.url), t, "https"));
    expect(w.requests).toEqual([
      { kind: "connect", target: `127.0.0.1:${t.port}`, proxyAuthorization: WITNESS_AUTHORIZATION },
    ]);
  });

  it.each([
    ["an IPv4 proxy", "127.0.0.1:{port}"],
    ["an IPv6 proxy", "[::1]:{port}"],
  ])(
    "%s down: the failure names the proxy, nothing reaches the target directly, no secret echoed",
    async (_label, authority) => {
      const t = await target();
      const address = authority.replace("{port}", `${await closedPort()}`);

      const error = await refusal(
        callVia(
          upstreamAt(`http://proxy-user:${encodeURIComponent(WITNESS_PASSWORD)}@${address}`),
          t,
        ),
      );
      expect(error.code).toBe("upstream_unreachable");
      expect(error.message).toBe(
        `127.0.0.1 could not be reached through the egress proxy ${address}`,
      );
      expect(t.connections()).toBe(0);
    },
  );

  it.each([["http"], ["https"]])(
    "credentials refused (407, %s target): a transport failure naming the proxy, nothing direct",
    async (scheme) => {
      const t = await target(scheme);
      const w = await startWitnessProxy();
      closers.push(w.close);

      const error = await refusal(
        callVia(upstreamAt(`http://intruder:wrong@127.0.0.1:${w.port}`), t, scheme),
      );
      expect(error.code).toBe("upstream_unreachable");
      expect(error.message).toBe(
        `127.0.0.1 could not be reached: the egress proxy 127.0.0.1:${w.port} refused the request with 407 Proxy Authentication Required`,
      );
      expect(`${error.message}${String(error.cause ?? "")}`).not.toContain("wrong");
      expect(error.message).not.toContain(TOKEN);
      expect(w.requests).toHaveLength(1);
      expect(t.connections()).toBe(0);
    },
  );

  it("without a proxy, the call goes direct", async () => {
    const t = await target();
    const res = await withEnv({ EGRESS_ALLOW_INTERNAL_HOSTS: "127.0.0.1" }, () =>
      proxyCall({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        actor: { type: "user", id: ctx.user.id },
        reach: "own",
        integrationId: PACKAGE_ID,
        method: "GET",
        target: `http://127.0.0.1:${t.port}/x`,
        headers: {},
        upstreamProxy: null,
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("x-via-witness")).toBeNull();
    expect(t.hits).toEqual(["/x"]);
  });
});
