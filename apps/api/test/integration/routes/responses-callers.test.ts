// SPDX-License-Identifier: Apache-2.0

/**
 * The callers of the Responses API beyond a plain API key: each one is judged as on the launch route
 * and the run reads.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as jose from "jose";
import OpenAI from "openai";
import { and, eq } from "drizzle-orm";
import { endUsers, oidcEndUserProfiles, organizationMembers } from "@appstrate/db/schema";
import { prefixedId } from "@appstrate/db/ids";
import { getTestApp } from "../../helpers/app.ts";
import { assistantOf } from "../../helpers/assistant.ts";
import { authHeaders, createTestUser, memberContext } from "../../helpers/auth.ts";
import { db } from "../../helpers/db.ts";
import { messageHeaders } from "../../helpers/message-headers.ts";
import { mintMcpInstanceToken } from "../../helpers/mcp.ts";
import { gatedAnswer, responsesSuite, watchJudgings } from "../../helpers/responses-api.ts";
import { waitUntil } from "../../helpers/run-connection-fixtures.ts";
import { runEnded, scriptModel } from "../../helpers/scripted-model.ts";
import { seedEndUser } from "../../helpers/seed.ts";
import { pgNotify } from "../../helpers/sse.ts";
import { overrideJwks } from "../../../src/modules/oidc/services/enduser-token.ts";

describe("a caller of the Responses API beyond a plain API key", () => {
  const api = responsesSuite();
  let signingKey: jose.CryptoKey;
  let keys: jose.JWK[];

  beforeAll(async () => {
    const pair = await jose.generateKeyPair("ES256", { extractable: true });
    signingKey = pair.privateKey;
    keys = [{ ...(await jose.exportJWK(pair.publicKey)), kid: "test", alg: "ES256", use: "sig" }];
  });
  afterAll(() => overrideJwks(null));

  const bearing = (token: string, defaultHeaders: Record<string, string> = {}) =>
    new OpenAI({ baseURL: api.served.baseURL, apiKey: token, defaultHeaders });

  /** A token of the platform's own OAuth server. */
  function signed(subject: string, claims: jose.JWTPayload, lifetime = "2m") {
    overrideJwks(async () => ({ keys }));
    return new jose.SignJWT(claims)
      .setProtectedHeader({ alg: "ES256", kid: "test" })
      .setIssuer(`${process.env.APP_URL!}/api/auth`)
      .setAudience(process.env.APP_URL!)
      .setIssuedAt()
      .setExpirationTime(lifetime)
      .setSubject(subject)
      .sign(signingKey);
  }

  /** An end user of the space, and what signs its tokens. */
  async function signedInEndUser() {
    const { id: authUserId } = await createTestUser();
    const endUserId = prefixedId("eu");
    const spaceId = api.ctx.defaultSpaceId;
    await db.insert(endUsers).values({ id: endUserId, spaceId, orgId: api.ctx.orgId });
    await db
      .insert(oidcEndUserProfiles)
      .values({ endUserId, authUserId, emailVerified: true, status: "active" });
    const token = (scope: string, lifetime?: string) =>
      signed(
        authUserId,
        { actor_type: "end_user", end_user_id: endUserId, space_id: spaceId, scope },
        lifetime,
      );
    return { endUserId, token };
  }

  it("an end user's own token launches and reads that end user's responses", async () => {
    const { endUserId, token } = await signedInEndUser();
    // Its token names its space: the official client needs nothing more.
    const client = bearing(await token("openid agents:run runs:read runs:cancel"));
    const response = await client.responses.create({ model: api.agent, input: "Hi" });
    expect(response).toMatchObject({ status: "completed", output_text: "Hello there." });
    expect((await runEnded(response.id)).endUserId).toBe(endUserId);
    expect(await client.responses.retrieve(response.id)).toMatchObject({ id: response.id });

    const reader = bearing(await token("openid runs:read"));
    const refused = reader.responses.create({ model: api.agent, input: "Hi" });
    expect(await refused.catch((err: unknown) => err)).toMatchObject({ status: 403 });
    const theirs = await api.client.responses.create({ model: api.agent, input: "Hi" });
    const hidden = client.responses.retrieve(theirs.id);
    expect(await hidden.catch((err: unknown) => err)).toMatchObject({ status: 404 });
  });

  it("an answer ends with the token it was opened with, and its run goes on", async () => {
    const { token } = await signedInEndUser();
    const answer = gatedAnswer();
    scriptModel(async () => {
      answer.write("Hel");
      return answer.response;
    });
    const client = bearing(await token("openid agents:run runs:read", "3s"));
    const stream = await client.responses.create({ model: api.agent, input: "Hi", stream: true });
    let runId = "";
    const read = async () => {
      for await (const event of stream) {
        if (event.type === "response.created") runId = event.response.id;
      }
    };
    expect(await read().catch((err: unknown) => err)).toBeInstanceOf(Error);
    answer.end();
    expect(await runEnded(runId)).toMatchObject({ status: "success" });
  }, 15_000);

  describe("whose access may have changed while its answer is held", () => {
    const here = () => ({ "X-Org-Id": api.ctx.orgId, "X-Space-Id": api.ctx.defaultSpaceId });
    const memberSignedIn = async () => {
      const { user } = await memberContext(api.ctx, "admin");
      const token = await signed(user.id, { actor_type: "user", scope: "openid" });
      return { user, client: bearing(token, here()) };
    };

    /** What `client` is answered when `signal` is raised between the two halves of "Hello". */
    async function answerAcross(client: OpenAI, signal: () => Promise<unknown>) {
      const model = gatedAnswer();
      scriptModel(async () => {
        model.write("Hel");
        return model.response;
      });
      using judgings = watchJudgings();
      const stream = await client.responses.create({ model: api.agent, input: "Hi", stream: true });
      let text = "";
      try {
        for await (const event of stream) {
          if (event.type !== "response.output_text.delta") continue;
          text += event.delta;
          if (text !== "Hel") continue;
          await signal();
          await waitUntil("a judging", () => judgings.answered() > 0);
          model.write("lo");
          model.end();
        }
      } catch (err) {
        return { text, error: err as Error };
      }
      return { text };
    }

    const everyMember = () => pgNotify("authz_change", { org_id: api.ctx.orgId, user_ids: null });

    const callers: [string, () => Promise<OpenAI>][] = [
      [
        "an API key acting for an end user",
        async () => {
          const { orgId, defaultSpaceId: spaceId } = api.ctx;
          const { id } = await seedEndUser({ orgId, spaceId });
          return api.client.withOptions({ defaultHeaders: { "Appstrate-User": id } });
        },
      ],
      [
        "a session",
        async () => {
          const defaultHeaders = { ...authHeaders(api.ctx), Authorization: null };
          return new OpenAI({ baseURL: api.served.baseURL, apiKey: "none", defaultHeaders });
        },
      ],
      ["a user's token", async () => (await memberSignedIn()).client],
      [
        "an end user's token",
        async () => bearing(await (await signedInEndUser()).token("openid agents:run runs:read")),
      ],
      [
        "the chat's bearer",
        async () => {
          const { Authorization, ...headers } = messageHeaders(api.ctx, api.ctx.orgId, {
            permissions: ["agents:run", "runs:read"],
          });
          return bearing(Authorization!.slice("Bearer ".length), { ...here(), ...headers });
        },
      ],
    ];
    it.each(callers)("%s that still reads the run keeps its answer", async (_, client) => {
      expect(await answerAcross(await client(), everyMember)).toEqual({ text: "Hello" });
    });

    it("a user's token loses it once its user has left the organization", async () => {
      const { user, client } = await memberSignedIn();
      const leave = async () => {
        const { orgId } = api.ctx;
        await db
          .delete(organizationMembers)
          .where(
            and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, user.id)),
          );
        await pgNotify("membership_change", { org_id: orgId, user_id: user.id, op: "removed" });
      };
      expect(await answerAcross(client, leave)).toMatchObject({
        text: "Hel",
        error: { message: expect.stringContaining("The run goes on") },
      });
    });
  });

  it("the chat's own bearer is held to its permissions and its spaces", async () => {
    const bearer = (permissions: string[], spaceIds: string[]) => {
      const { Authorization, ...headers } = messageHeaders(api.ctx, api.ctx.orgId, {
        permissions,
        spaceIds,
      });
      return bearing(Authorization!.slice("Bearer ".length), {
        ...headers,
        "X-Space-Id": api.ctx.defaultSpaceId,
      });
    };
    const ask = (client: OpenAI) =>
      client.responses
        .create({ model: api.agent, input: "Hi" })
        .catch((err: unknown) => err as InstanceType<typeof OpenAI.APIError>);
    const space = api.ctx.defaultSpaceId;
    expect(await ask(bearer(["agents:run", "runs:read"], [space]))).toMatchObject({
      status: "completed",
    });
    expect(await ask(bearer(["runs:read"], [space]))).toMatchObject({ status: 403 });
    expect(await ask(bearer(["agents:run", "runs:read"], []))).toMatchObject({ status: 404 });
  });

  it("a person's assistant answers its owner, to any client of the format, and nobody else", async () => {
    const owner = await memberContext(api.ctx, "member");
    const { packageId: model, scope } = await assistantOf(owner);
    const as = async (userId: string) =>
      bearing(await signed(userId, { actor_type: "user", scope: "openid" }), {
        "X-Org-Id": scope.orgId,
        "X-Space-Id": scope.spaceId,
      });
    const client = await as(owner.user.id);
    const first = await client.responses.create({ model, input: "Hi" });
    expect(first).toMatchObject({ status: "completed", output_text: "Hello there." });
    const next = await client.responses.create({
      model,
      input: "And then?",
      previous_response_id: first.id,
    });
    expect(next).toMatchObject({ status: "completed", previous_response_id: first.id });
    // A client that keeps the conversation itself sends it whole.
    const input = [
      { role: "user" as const, content: "Hi" },
      { role: "assistant" as const, content: "Hello there." },
      { role: "user" as const, content: "And then?" },
    ];
    expect(await client.responses.create({ model, input })).toMatchObject({ status: "completed" });

    const other = (await as(api.ctx.user.id)).responses;
    const refused = { status: 404 };
    expect(await other.retrieve(first.id).catch((err: unknown) => err)).toMatchObject(refused);
    const asked = other.create({ model, input: "Hi" });
    expect(await asked.catch((err: unknown) => err)).toMatchObject(refused);
  });

  it("an MCP client's token stays on the MCP endpoint", async () => {
    const token = await mintMcpInstanceToken(getTestApp(), api.ctx);
    const client = bearing(token, {
      "X-Org-Id": api.ctx.orgId,
      "X-Space-Id": api.ctx.defaultSpaceId,
    });
    const refused = client.responses.create({ model: api.agent, input: "Hi" });
    expect(await refused.catch((err: unknown) => err)).toMatchObject({
      status: 401,
      type: "invalid_request_error",
    });
  });
});
