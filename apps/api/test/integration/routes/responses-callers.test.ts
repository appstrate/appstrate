// SPDX-License-Identifier: Apache-2.0

/**
 * The bearers of the Responses API that are no API key: each one is judged as on the launch route
 * and the run reads.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as jose from "jose";
import OpenAI from "openai";
import { endUsers, oidcEndUserProfiles } from "@appstrate/db/schema";
import { prefixedId } from "@appstrate/db/ids";
import { getTestApp } from "../../helpers/app.ts";
import { createTestUser } from "../../helpers/auth.ts";
import { db } from "../../helpers/db.ts";
import { loopbackHeaders } from "../../helpers/loopback.ts";
import { mintMcpInstanceToken } from "../../helpers/mcp.ts";
import { gatedAnswer, responsesSuite } from "../../helpers/responses-api.ts";
import { runEnded, scriptModel } from "../../helpers/scripted-model.ts";
import { overrideJwks } from "../../../src/modules/oidc/services/enduser-token.ts";

describe("a bearer of the Responses API that is no API key", () => {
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

  /** An end user of the space, and what signs its tokens. */
  async function signedInEndUser() {
    overrideJwks(async () => ({ keys }));
    const { id: authUserId } = await createTestUser();
    const endUserId = prefixedId("eu");
    const spaceId = api.ctx.defaultSpaceId;
    await db.insert(endUsers).values({ id: endUserId, spaceId, orgId: api.ctx.orgId });
    await db
      .insert(oidcEndUserProfiles)
      .values({ endUserId, authUserId, emailVerified: true, status: "active" });
    const token = (scope: string, lifetime = "2m") =>
      new jose.SignJWT({
        actor_type: "end_user",
        end_user_id: endUserId,
        space_id: spaceId,
        scope,
      })
        .setProtectedHeader({ alg: "ES256", kid: "test" })
        .setIssuer(`${process.env.APP_URL!}/api/auth`)
        .setAudience(process.env.APP_URL!)
        .setIssuedAt()
        .setExpirationTime(lifetime)
        .setSubject(authUserId)
        .sign(signingKey);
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

  it("the chat's own bearer is held to its permissions and its spaces", async () => {
    const bearer = (permissions: string[], spaceIds: string[]) => {
      const { Authorization, ...headers } = loopbackHeaders(api.ctx, api.ctx.orgId, {
        orgRole: "owner",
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
