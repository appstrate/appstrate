// SPDX-License-Identifier: Apache-2.0

/**
 * What an agent's manifest may hold under `dev.appstrate/interaction`, at every door that writes it.
 * A member Appstrate does not know is refused to the write that brings it, and kept wherever it
 * already is. One it knows, with a value it cannot have, is refused everywhere.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { zipSync } from "fflate";
import { packages, packageVersions, runs } from "@appstrate/db/schema";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { triggerScheduledRun } from "../../../src/services/scheduler.ts";
import type { AgentManifest } from "../../../src/types/index.ts";
import { getTestApp } from "../../helpers/app.ts";
import {
  authHeaders,
  createTestContext,
  createTestOrg,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedAskingTurn } from "../../helpers/conversation-fixtures.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { etagVersion, ifMatch } from "../../helpers/etag.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { waitForRunPipelineSettled } from "../../helpers/run-connection-fixtures.ts";
import {
  created,
  scriptedRuns,
  scriptModel,
  seedScriptedModel,
} from "../../helpers/scripted-model.ts";
import { seedAgent, seedInlineAgent, seedPublishedVersion } from "../../helpers/seed.ts";

const app = getTestApp();
const ID = "@msgorg/writer";
const KEY = "dev.appstrate/interaction";

/** A manifest whose `_meta` is `interaction` under our key, beside another vendor's extension. */
const manifest = (interaction: unknown, display_name = "Writer") => ({
  name: ID,
  version: "1.0.0",
  type: "agent",
  schema_version: "0.3",
  display_name,
  author: "tester",
  _meta: { [KEY]: interaction, "com.example/chat": { message: { require: true } } },
});

/** Each unknown member, where its refusal points and the members it names. */
const UNKNOWN = [
  [{ message: { require: true } }, "message.require", "`message` takes `required`, `attachments`"],
  [{ tone: "formal" }, "tone", `\`${KEY}\` takes \`message\`. An agent that takes a message`],
] as const;

/** Each known member with a value it cannot have, and where its refusal points. */
const INVALID = [
  [{ message: true }, ".message"],
  [{ message: { required: "yes" } }, ".message.required"],
  ["message", ""],
] as const;

describe("the members of an agent's interaction extension", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "msgorg" });
  });

  const send = (method: string, path: string, body?: unknown, headers = {}) =>
    app.request(path, {
      method,
      headers: authHeaders(ctx, { "Content-Type": "application/json", ...headers }),
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  const create = (m: unknown) =>
    send("POST", "/api/packages/agents", { manifest: m, content: "Write." });
  const upload = (door: string, m: unknown) => {
    const encode = (text: string) => new TextEncoder().encode(text);
    const archive = zipSync({
      "manifest.json": encode(JSON.stringify(m)),
      "prompt.md": encode("Write."),
    });
    const body = new FormData();
    body.append("file", new File([new Uint8Array(archive)], "writer.afps"));
    return app.request(`/api/packages/${door}`, {
      method: "POST",
      headers: authHeaders(ctx),
      body,
    });
  };

  const draft = async (id = ID) => {
    const [row] = await db
      .select({ manifest: packages.draftManifest, version: packages.lockVersion })
      .from(packages)
      .where(eq(packages.id, id));
    return row && { manifest: row.manifest as ReturnType<typeof manifest>, version: row.version };
  };
  const save = async (m: unknown) =>
    send(
      "PATCH",
      `/api/packages/agents/${ID}`,
      { manifest: m, content: "Write." },
      ifMatch((await draft())!.version),
    );
  const forkElsewhere = async () => {
    const { org, defaultSpaceId } = await createTestOrg(ctx.user.id, { slug: "forkorg" });
    const there = { "X-Org-Id": org.id, "X-Space-Id": defaultSpaceId };
    return send("POST", `/api/packages/${ID}/fork`, {}, there);
  };

  async function expectRefused(res: Response, path: string, message = "") {
    const body = (await res.json()) as { errors?: { field: string; message: string }[] };
    expect(res.status, JSON.stringify(body)).toBe(400);
    const [error, ...rest] = body.errors ?? [];
    expect(rest).toEqual([]);
    expect(error).toMatchObject({ code: "invalid_manifest" });
    expect(error!.field).toBe(`manifest._meta.${KEY}${path}`);
    expect(error!.message).toContain(message);
  }

  describe("one Appstrate does not know", () => {
    it.each(UNKNOWN)("%j is refused to the write that brings it", async (brought, path, names) => {
      await expectRefused(await create(manifest(brought)), `.${path}`, names);
      expect(await draft()).toBeUndefined();

      const created = await create(manifest({ message: {} }));
      expect(created.status).toBe(201);
      expect(etagVersion(created)).toBe((await draft())!.version);
      await expectRefused(await save(manifest(brought)), `.${path}`, names);
      expect((await draft())!.manifest._meta).toEqual(manifest({ message: {} })._meta);
    });

    it("is kept from an archive on, warned about there, and changes nothing", async () => {
      const interaction = {
        message: { require: true, required: true },
        tone: { style: "formal", words: [1, 2] },
      };
      const kept = manifest(interaction)._meta;
      for (const door of ["import", "import-bundle"]) {
        await db.delete(packages).where(eq(packages.id, ID));
        const imported = await upload(door, manifest(interaction));
        const { warnings } = (await imported.json()) as { warnings: string[] };
        expect(imported.status).toBe(201);
        expect(warnings.filter((warning) => warning.includes("_meta"))).toEqual(
          [`${KEY}.message.require`, `${KEY}.tone`].map((member) =>
            expect.stringMatching(
              new RegExp(`_meta: '${member}' is not read by this version of Appstrate`),
            ),
          ),
        );
        expect((await draft())!.manifest._meta).toEqual(kept);
      }

      expect((await save(manifest(interaction, "Renamed"))).status).toBe(200);
      const published = await send("POST", `/api/packages/agents/${ID}/versions`, {
        version: "1.1.0",
      });
      expect(published.status, await published.clone().text()).toBe(201);
      expect((await draft())!.manifest).toMatchObject({ display_name: "Renamed", _meta: kept });

      expect((await save(manifest({ message: { required: true } }))).status).toBe(200);
      const restored = await send("POST", `/api/packages/agents/${ID}/versions/1.1.0/restore`);
      expect(restored.status).toBe(200);
      expect((await draft())!.manifest._meta).toEqual(kept);

      const forked = await forkElsewhere();
      expect(forked.status, await forked.clone().text()).toBe(201);
      expect((await draft("@forkorg/writer"))!.manifest._meta).toEqual(kept);
    });

    it("may be left alone or removed, never changed nor brought back", async () => {
      const kept = { message: { require: { when: ["first"] } }, tone: "formal" };
      expect((await upload("import", manifest(kept))).status).toBe(201);
      const changed = { ...kept, message: { require: { when: ["always"] } } };
      await expectRefused(await save(manifest(changed)), ".message.require");
      await expectRefused(await save(manifest({ ...kept, tone: "plain" })), ".tone");

      // What Appstrate knows changes beside it.
      const beside = { ...kept, message: { ...kept.message, attachments: true } };
      expect((await save(manifest(beside))).status).toBe(200);
      const without = { ...beside, message: { attachments: true } };
      expect((await save(manifest(without))).status).toBe(200);
      expect((await draft())!.manifest._meta[KEY]).toEqual(without);
      await expectRefused(await save(manifest(beside)), ".message.require");
    });
  });

  describe("one it knows, with a value it cannot have", () => {
    /** Stored whatever it holds, as a draft no door would take. */
    const seedDraft = (interaction: unknown) =>
      seedAgent({
        id: ID,
        orgId: ctx.orgId,
        homeSpaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        draftManifest: manifest(interaction),
        draftContent: "Write.",
      });

    it.each(INVALID)("%j is not created, saved nor imported", async (invalid, path) => {
      await expectRefused(await create(manifest(invalid)), path);
      for (const door of ["import", "import-bundle"]) {
        const refused = await upload(door, manifest(invalid));
        expect(refused.status, await refused.text()).toBe(400);
      }
      expect(await draft()).toBeUndefined();

      await seedDraft(invalid);
      await expectRefused(await save(manifest(invalid, "Renamed")), path);
      expect((await draft())!.manifest.display_name).toBe("Writer");
    });

    it.each(INVALID)("%j is not published, restored nor forked", async (invalid, path) => {
      await seedDraft(invalid);
      await expectRefused(
        await send("POST", `/api/packages/agents/${ID}/versions`, { version: "1.0.0" }),
        path,
      );
      expect(await db.select().from(packageVersions)).toEqual([]);

      await seedPublishedVersion(ID, "1.0.0", { manifest: manifest(invalid) });
      await expectRefused(await forkElsewhere(), path);
      expect(await draft("@forkorg/writer")).toBeUndefined();
      await expectRefused(
        await send("POST", `/api/packages/agents/${ID}/versions/1.0.0/restore`),
        path,
      );
    });
  });

  describe("at a launch", () => {
    let restoreSystemPackages: () => void;
    scriptedRuns(() => restoreSystemPackages());

    beforeEach(async () => {
      restoreSystemPackages = await installRuntimeBoundSystemPackages();
      await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
      scriptModel(async () => "Done.");
    });

    const inline = (interaction: unknown) => ({
      ...manifest(interaction),
      name: "@inline/writer",
      version: "0.0.0",
    });

    const LETTER = {
      type: "object",
      properties: { text: { type: "string" }, copies: { type: "array" } },
      required: ["text"],
    };
    it.each<[string, object, object, unknown]>([
      ["one beside a text", { tone: "request" }, { type: "string" }, "Write to Ada."],
      [
        "one that names an object",
        { message_field: "request" },
        LETTER,
        { text: "Write to Ada.", copies: ["Bob"] },
      ],
    ])(
      "are without effect when Appstrate does not know them, %s: the agent runs on its parameters",
      async (_, interaction, field, request) => {
        const input = { request };
        const written = {
          ...manifest(interaction),
          input: { schema: { type: "object", properties: { request: field } } },
        };
        const imported = await upload("import", written);
        expect(imported.status, await imported.text()).toBe(201);

        const door = `/api/agents/${ID}/run`;
        for (const [query, version_override] of [
          ["", undefined],
          ["?version=draft", "draft"],
        ]) {
          const first = await created(await send("POST", `${door}${query}`, { input }));
          await waitForRunPipelineSettled();
          await created(await send("POST", `${door}${query}`, { rerun_from: first.id }));
          const schedule = await created(
            await send("POST", `/api/agents/${ID}/schedules`, {
              cron_expression: "0 9 * * *",
              version_override,
              input,
            }),
          );
          await triggerScheduledRun(schedule.id);
          await waitForRunPipelineSettled();
        }
        const launched = await db.select().from(runs);
        expect(launched).toHaveLength(6);
        for (const run of launched) {
          expect(run).toMatchObject({ status: "success", input, message: null });
        }
        const [draft] = await db.select().from(packages).where(eq(packages.id, ID));
        expect(draft!.draftManifest).toMatchObject(written);

        const said = await send("POST", door, { message: { text: "Write to Ada." }, input });
        expect(await said.json()).toMatchObject({ status: 400, code: "agent_takes_no_message" });
      },
    );

    it("of an inline run are judged as a creation's", async () => {
      const validate = (interaction: unknown) =>
        send("POST", "/api/runs/inline/validate", {
          manifest: inline(interaction),
          prompt: "Write.",
          message: { text: "Hello" },
        });
      const accepted = await validate({ message: { required: true, attachments: true } });
      expect(accepted.status, await accepted.text()).toBe(200);
      for (const [brought, path, names] of UNKNOWN) {
        const refused = await validate(brought);
        expect(refused.status).toBe(400);
        const { errors } = (await refused.json()) as { errors: { message: string }[] };
        expect(errors).toMatchObject([{ code: "invalid_inline_manifest" }]);
        expect(errors[0]!.message).toStartWith(`manifest._meta.${KEY}.${path}: `);
        expect(errors[0]!.message).toContain(names);
      }
      expect((await validate({ message: { required: "yes" } })).status).toBe(400);
    });

    it("of an inline run bring nothing with an answer, which goes on with what it recorded", async () => {
      const shadow = await seedInlineAgent({
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        manifest: inline({ message: { require: true }, tone: "formal" }) as AgentManifest,
        prompt: "Write.",
      });
      const asked = await seedAskingTurn(ctx, shadow);
      const answered = await send("POST", `/api/runs/${asked.id}/answer`, {
        answers: [{ choices: ["Monthly"] }],
      });
      expect(answered.status, await answered.text()).toBe(201);
    });
  });
});
