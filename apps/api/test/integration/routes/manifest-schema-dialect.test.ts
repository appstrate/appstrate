// SPDX-License-Identifier: Apache-2.0

/**
 * A manifest whose JSON Schema names another draft than AFPS's 2020-12 is refused with a 400 naming
 * the schema, at every door that takes a manifest.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { zipSync } from "fflate";
import { packages, runs } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { expectProblem } from "../../helpers/assertions.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { RUNNER_PROTOCOL_HEADERS } from "../../helpers/runner-protocol.ts";

const app = getTestApp();
const DRAFT_07 = "http://json-schema.org/draft-07/schema#";
const AGENT = "@dialect/agent";

function agentManifest($schema?: string) {
  return {
    name: AGENT,
    version: "1.0.0",
    type: "agent",
    schema_version: "0.3",
    display_name: "Agent",
    input: {
      schema: {
        ...($schema ? { $schema } : {}),
        type: "object",
        properties: { topic: { type: "string" } },
      },
    },
  };
}

describe("a manifest whose input schema names JSON Schema draft-07", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "dialect" });
  });

  const send = async (method: string, path: string, body: unknown, headers = {}) =>
    app.request(path, {
      method,
      headers: { ...authHeaders(ctx), "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  const upload = (path: string) => {
    const encode = (text: string) => new TextEncoder().encode(text);
    const archive = zipSync({
      "manifest.json": encode(JSON.stringify(agentManifest(DRAFT_07))),
      "prompt.md": encode("Write."),
    });
    const body = new FormData();
    body.append("file", new File([archive], "agent.afps"));
    return app.request(path, { method: "POST", headers: authHeaders(ctx), body });
  };

  const inline = { manifest: agentManifest(DRAFT_07), prompt: "Write." };

  const doors: [string, string, () => Promise<Response>][] = [
    ["an inline run", "invalid_inline_manifest", () => send("POST", "/api/runs/inline", inline)],
    [
      "the inline dry run",
      "validation_failed",
      () => send("POST", "/api/runs/inline/validate", inline),
    ],
    [
      "a remote inline run",
      "invalid_inline_manifest",
      () =>
        send(
          "POST",
          "/api/runs/remote",
          { source: { kind: "inline", ...inline }, spaceId: ctx.defaultSpaceId },
          RUNNER_PROTOCOL_HEADERS,
        ),
    ],
    [
      "the creation of an agent",
      "validation_failed",
      () =>
        send("POST", "/api/packages/agents", {
          manifest: agentManifest(DRAFT_07),
          content: "Write.",
        }),
    ],
  ];

  it.each(doors)("%s names the schema", async (_door, code, request) => {
    const problem = await expectProblem(await request(), 400, { code });
    expect(problem.errors).toEqual([
      expect.objectContaining({
        field: "manifest.input.schema",
        message: expect.stringContaining("JSON Schema 2020-12 only"),
      }),
    ]);
    expect(await db.select().from(runs)).toEqual([]);
    expect(await db.select().from(packages)).toEqual([]);
  });

  it("the save of an agent names the schema and changes nothing", async () => {
    const path = `/api/packages/agents/${AGENT}`;
    const created = await send("POST", "/api/packages/agents", {
      manifest: agentManifest("https://json-schema.org/draft/2020-12/schema"),
      content: "Write.",
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const [before] = await db.select().from(packages);

    const read = await app.request(path, { headers: authHeaders(ctx) });
    const saved = await send(
      "PATCH",
      path,
      { manifest: agentManifest(DRAFT_07), content: "Write." },
      { "If-Match": read.headers.get("etag")! },
    );

    const problem = await expectProblem(saved, 400, { code: "validation_failed" });
    expect(problem.errors).toMatchObject([{ field: "manifest.input.schema" }]);
    expect(await db.select().from(packages)).toEqual([before!]);
  });

  it.each([
    ["/api/packages/import", "invalid_manifest"],
    ["/api/packages/import-bundle", "invalid_request"],
  ])("%s names the schema", async (path, code) => {
    const problem = await expectProblem(await upload(path), 400, { code });
    expect(problem.detail).toContain("input.schema: AFPS takes JSON Schema 2020-12 only");
    expect(await db.select().from(packages)).toEqual([]);
  });
});
