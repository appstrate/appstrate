// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { reconnectOAuthCredential } from "../../../src/services/model-providers/credentials.ts";
import {
  readQuotaSetAside,
  recordQuotaSetAside,
} from "../../../src/services/model-providers/quota-set-aside.ts";
import { subscriptionModelRequests } from "../../../src/services/model-providers/subscription-requests.ts";
import {
  inProcessRunTransport,
  setInProcessRunTransport,
} from "../../../src/services/run-launcher/run-transport.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { truncateAll } from "../../helpers/db.ts";
import { seedTestModelProviders } from "../../helpers/model-providers.ts";
import { seedOrgModelProviderOAuth } from "../../helpers/seed.ts";
import { TEST_OAUTH_PROVIDER_ID } from "../../helpers/test-oauth-provider.ts";

const MODEL = "claude-opus";
const EXHAUSTED = {
  status: 429,
  headers: {
    "content-type": "application/json",
    "retry-after": "97879",
    "anthropic-ratelimit-unified-representative-claim": "seven_day",
    "x-should-retry": "true",
  },
};

describe("subscriptionModelRequests — what it does with a provider's reply", () => {
  const composed = inProcessRunTransport();
  let ctx: TestContext;
  let connection: { orgId: string; credentialId: string };

  beforeEach(async () => {
    await truncateAll();
    seedTestModelProviders();
    ctx = await createTestContext({ orgSlug: "subrequests" });
    const { id } = await seedOrgModelProviderOAuth({
      orgId: ctx.orgId,
      providerId: TEST_OAUTH_PROVIDER_ID,
      accessToken: "token-1",
    });
    connection = { orgId: ctx.orgId, credentialId: id };
  });
  afterEach(() => {
    setInProcessRunTransport(composed);
  });

  /** The reply the loop gets when the provider answers `reply`. */
  function request(reply: Response): Promise<Response> {
    setInProcessRunTransport({ platform: composed.platform, provider: async () => reply });
    const unread = () => Promise.reject(new Error("no token is read"));
    return subscriptionModelRequests(connection, MODEL, { read: unread, refresh: unread }).fetch(
      "https://provider.test/v1/messages",
      { method: "POST", headers: { authorization: "Bearer token-1" } },
    );
  }

  /** A body the test feeds, and whether its reader went away. */
  function fedBody() {
    let feed!: ReadableStreamDefaultController<Uint8Array>;
    const seen = { cancelled: false };
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        feed = controller;
      },
      cancel: () => {
        seen.cancelled = true;
      },
    });
    const send = (text: string) => feed.enqueue(new TextEncoder().encode(text));
    return { body, seen, send, end: () => feed.close() };
  }

  it("hands back a streamed reply as it comes, byte for byte", async () => {
    const { body, send, end } = fedBody();
    const provider = new Response(body, { headers: { "x-request-id": "r1" } });

    const reply = await request(provider);
    expect(reply).toBe(provider);

    const reader = reply.body!.getReader();
    send("event: a\n\n");
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("event: a\n\n");
    send("event: é\n\n");
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("event: é\n\n");
    end();
    expect((await reader.read()).done).toBe(true);
  });

  it("sets the connection aside before the loop sees an exhausted quota, whose reply is whole", async () => {
    const text = JSON.stringify({
      error: { type: "rate_limit_error", message: "x".repeat(200_000) },
    });
    const provider = new Response(text, EXHAUSTED);

    const reply = await request(provider);

    expect((await readQuotaSetAside(connection)).connection).toBeGreaterThan(
      Date.now() + 97_000_000,
    );
    expect(reply).toBe(provider);
    expect(reply.headers.get("retry-after")).toBe("97879");
    expect(await reply.text()).toBe(text);
  });

  it("does not wait for an error body that never ends", async () => {
    const { body, send, seen } = fedBody();
    const sent = JSON.stringify({ error: { code: "insufficient_quota" } });
    send(sent);

    const reply = await request(new Response(body, { status: 429 }));

    // What had come was read: the code alone names this quota.
    expect((await readQuotaSetAside(connection)).connection).toBeDefined();
    const reader = reply.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(sent);
    // The loop giving up still closes the provider's body.
    await reader.cancel();
    expect(seen.cancelled).toBe(true);
  }, 10_000);

  it("leaves a reconnected subscription in service when its old token is refused", async () => {
    const reconnected = await reconnectOAuthCredential({
      id: connection.credentialId,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      providerId: TEST_OAUTH_PROVIDER_ID,
      accessToken: "token-2",
      refreshToken: "refresh-2",
    });
    expect(reconnected).toBe(true);

    expect((await request(new Response("{}", EXHAUSTED))).status).toBe(429);

    expect(await readQuotaSetAside(connection)).toEqual({ models: {} });
  });

  it("lifts the set-aside on a success, and leaves it on any other failure", async () => {
    await recordQuotaSetAside(connection, MODEL, {
      until: Date.now() + 3_600_000,
      scope: "connection",
    });
    const setAside = async () => (await readQuotaSetAside(connection)).connection !== undefined;

    await request(new Response("overloaded", { status: 529 }));
    expect(await setAside()).toBe(true);

    await request(new Response("ok"));
    const deadline = Date.now() + 2_000;
    while ((await setAside()) && Date.now() < deadline) await Bun.sleep(5);
    expect(await setAside()).toBe(false);
  });
});
