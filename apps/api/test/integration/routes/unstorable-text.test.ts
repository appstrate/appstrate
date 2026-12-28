// SPDX-License-Identifier: Apache-2.0

/**
 * PostgreSQL stores neither a NUL nor an unpaired UTF-16 surrogate. In a request, free text has
 * them replaced with U+FFFD, and an identifier is a 400 naming its field. The text a run is
 * launched with is in `launch-unstorable-text.test.ts`.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { auditEvents, packages } from "@appstrate/db/schema";
import { zipArtifact } from "@appstrate/core/zip";
import { getTestApp } from "../../helpers/app.ts";
import { expectProblem } from "../../helpers/assertions.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { expectRejectedField } from "../../helpers/body-validation.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { ifMatch } from "../../helpers/etag.ts";
import { seedEndUser, seedPackage, seedSpacePackage } from "../../helpers/seed.ts";
import { downloadPackageFiles } from "../../../src/services/package-items/storage.ts";

const app = getTestApp();
const NUL = "a\u0000b";
const LONE = "a\uD800b";
const SAFE = "a\uFFFDb";
const AGENT = "@textorg/agent";
const manifest = {
  name: AGENT,
  version: "1.0.0",
  type: "agent",
  schema_version: "0.3",
  display_name: "Agent",
};

describe("request text PostgreSQL cannot store", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "textorg" });
  });

  function send(method: string, path: string, body?: unknown, headers = {}) {
    return app.request(path, {
      method,
      headers: { ...authHeaders(ctx), "Content-Type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function accepted(method: string, path: string, body: unknown, headers = {}) {
    const res = await send(method, path, body, headers);
    const text = await res.text();
    expect(res.ok, text).toBe(true);
    return JSON.parse(text) as Record<string, unknown>;
  }

  const auditActions = async () =>
    (await db.select().from(auditEvents)).map(({ action }) => action);

  async function seedAgent() {
    await seedPackage({
      id: AGENT,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      draftManifest: manifest,
    });
    await seedSpacePackage(ctx.defaultSpaceId, AGENT);
  }

  describe("free text is replaced", () => {
    for (const [character, raw] of [
      ["a NUL", NUL],
      ["an unpaired surrogate", LONE],
    ] as const) {
      it(`names and labels holding ${character}, each change with its audit event`, async () => {
        const space = await accepted("POST", "/api/spaces", { name: raw });
        expect(space.name).toBe(SAFE);
        expect(await accepted("PATCH", "/api/profile", { displayName: raw })).toMatchObject({
          displayName: SAFE,
        });
        const endUser = await accepted("POST", "/api/end-users", {
          name: raw,
          metadata: { [raw]: raw },
        });
        expect(endUser).toMatchObject({ name: SAFE, metadata: { [SAFE]: SAFE } });
        await accepted("PATCH", `/api/end-users/${endUser.id}`, { name: `2 ${raw}` });
        expect(await auditActions()).toEqual(
          expect.arrayContaining(["space.created", "end_user.created", "end_user.updated"]),
        );
      });
    }

    it("a package's manifest and content, before they are stored and hashed", async () => {
      await accepted("POST", "/api/packages/agents", {
        manifest: { ...manifest, description: NUL },
        content: `Say ${LONE}`,
      });
      const [row] = await db.select().from(packages).where(eq(packages.id, AGENT));
      expect(row).toMatchObject({
        draftManifest: { description: SAFE },
        draftContent: `Say ${SAFE}`,
      });
      const files = await downloadPackageFiles("agents", ctx.orgId, AGENT);
      expect(new TextDecoder().decode(files!["prompt.md"])).toBe(`Say ${SAFE}`);
    });
  });

  describe("an identifier is refused, naming its field", () => {
    beforeEach(seedAgent);

    const cases: [string, string, unknown, string][] = [
      ["POST", `/api/agents/${AGENT}/run`, { modelId: NUL }, "modelId"],
      [
        "POST",
        `/api/agents/${AGENT}/schedules`,
        { cron_expression: "0 0 1 1 *", model_id_override: NUL },
        "model_id_override",
      ],
      [
        "PUT",
        `/api/agents/${AGENT}/input-settings`,
        { values: {}, locked_fields: ["ok", LONE] },
        "locked_fields[1]",
      ],
      ["POST", "/api/end-users", { externalId: NUL }, "externalId"],
      ["POST", "/api/profiles/batch", { ids: [NUL] }, "ids[0]"],
    ];
    for (const [method, path, body, field] of cases) {
      it(`${field} of ${method} ${path}`, async () => {
        await expectRejectedField(await send(method, path, body), field);
      });
    }

    it("the model of a response", async () => {
      const res = await send("POST", "/api/responses", { model: NUL, input: NUL });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "validation_failed" } });
    });
  });

  describe("a package's bytes are never rewritten", () => {
    function importArchive(manifestJson: unknown, prompt: string) {
      const text = new TextEncoder();
      const body = new FormData();
      const zip = zipArtifact({
        "manifest.json": text.encode(JSON.stringify(manifestJson)),
        "prompt.md": text.encode(prompt),
      });
      body.set("file", new Blob([zip]), "agent.afps");
      return app.request("/api/packages/import", {
        method: "POST",
        headers: authHeaders(ctx),
        body,
      });
    }

    it("an archive holding a NUL is refused, in its manifest and in its content", async () => {
      const inManifest = await importArchive({ ...manifest, description: NUL }, "Say hi");
      const { detail } = await expectProblem(inManifest, 400, { code: "invalid_manifest" });
      expect(detail).toContain("description");
      const inContent = await importArchive(manifest, NUL);
      await expectProblem(inContent, 400, { code: "invalid_content" });
      expect((await importArchive(manifest, "Say hi")).status).toBe(201);
    });

    it("a file keeps its NUL, except the content the platform stores as text", async () => {
      await seedAgent();
      const write = (path: string, lockVersion: number) =>
        send(
          "PATCH",
          `/api/packages/agents/${AGENT}`,
          { operations: [{ op: "write", path, text: NUL }] },
          ifMatch(lockVersion),
        );
      const [row] = await db.select().from(packages).where(eq(packages.id, AGENT));
      await expectProblem(await write("prompt.md", row!.lockVersion), 400, {
        code: "invalid_bundle",
      });
      expect((await write("data/fixture.bin", row!.lockVersion)).status).toBe(200);
      const files = await downloadPackageFiles("agents", ctx.orgId, AGENT);
      expect(new TextDecoder().decode(files!["data/fixture.bin"])).toBe(NUL);
    });
  });

  describe("a URL holding a NUL is refused", () => {
    it("in a query parameter, naming it", async () => {
      await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
      await expectProblem(await send("GET", "/api/end-users?externalId=a%00b"), 400, {
        code: "nul_in_url",
        param: "externalId",
      });
    });

    it("in the path", async () => {
      const problem = await expectProblem(await send("GET", "/api/end-users/a%00b"), 400, {
        code: "nul_in_url",
      });
      expect(problem.param).toBeUndefined();
    });
  });

  it("Better Auth refuses a body field and a query parameter, naming each", async () => {
    const res = await send("POST", "/api/auth/change-password", {
      currentPassword: ctx.user.id,
      newPassword: `${NUL}-long-enough`,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("body.newPassword"),
    });
    expect((await send("GET", "/api/auth/callback/google?state=a%00b")).status).toBe(400);
  });
});
