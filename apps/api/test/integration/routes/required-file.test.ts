// SPDX-License-Identifier: Apache-2.0

/**
 * The file an agent requires, at each door that launches a run: asked of a request that opens an
 * exchange, never of one that goes on with a run. The same rule for the runs of a schedule:
 * `schedule-message.test.ts`; for the Responses API: `responses-refusals.test.ts`; for a run that
 * launches another: `integration/services/run-tree.test.ts`.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { packages, runs, spacePackages, uploads } from "@appstrate/db/schema";
import type { EnrichedRun } from "@appstrate/shared-types";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { createTestContext, authHeaders, type TestContext } from "../../helpers/auth.ts";
import { seedAskingTurn, seedTurn } from "../../helpers/conversation-fixtures.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { inlineAgentManifest } from "../../helpers/run-connection-fixtures.ts";
import { RUNNER_PROTOCOL_HEADERS } from "../../helpers/runner-protocol.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { seedSchedulableAgent } from "../../helpers/schedule-fixtures.ts";
import {
  created,
  postJson,
  runEnded,
  scriptedRuns,
  scriptModel,
  seedScriptedModel,
  taskOf,
} from "../../helpers/scripted-model.ts";
import { seedUpload } from "../../helpers/seed.ts";

const FILE = { type: "string", format: "uri", contentMediaType: "text/plain" };
const FILES = { type: "array", items: FILE };
const DATA = "data:text/plain;name=notes.txt;base64,TXkgbm90ZXM=";
const MESSAGE = { message: { text: "Read it" } };

const MISSING = "Field 'document' takes a file, and none is given";
const REFUSED = {
  status: 400,
  code: "validation_failed",
  errors: [{ field: "input.document", message: MISSING }],
};

type Body = Record<string, unknown>;

/** An agent whose one parameter is a file it requires, unless `required` says otherwise. */
const taking = (
  document: object,
  { required = ["document"], message = { attachments: true } as object | null } = {},
) => ({
  ...inlineAgentManifest(),
  input: { schema: { type: "object", properties: { document }, required } },
  ...(message ? { _meta: { "dev.appstrate/interaction": { message } } } : {}),
});

describe("a file an agent requires", () => {
  let ctx: TestContext;
  let restoreSystemPackages: () => void;
  /** The tasks the model of the runs received. */
  let tasks: string[];

  scriptedRuns(() => restoreSystemPackages());

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "requiredfile" });
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    tasks = [];
    scriptModel(async (body) => {
      tasks.push(taskOf(body));
      return "Done.";
    });
  });

  /** A published agent of the space. */
  async function seedAgent(manifest: object = taking(FILE), name = "reader"): Promise<string> {
    const id = `@${ctx.org.slug}/${name}`;
    await seedSchedulableAgent({
      id,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      manifest: { ...manifest, name: id, version: "1.0.0", author: "tester" },
    });
    return id;
  }

  const lockEmpty = (agent: string) =>
    db
      .update(spacePackages)
      .set({ inputSettings: { values: {}, locked: ["document"] } })
      .where(eq(spacePackages.packageId, agent));

  const upload = () => seedUpload(ctx, { name: "notes.txt", text: "My notes" });

  const launch = (agent: string, body: Body) => postJson(ctx, `/api/agents/${agent}/run`, body);

  /** A run launched and over. */
  async function turn(agent: string, body: Body): Promise<EnrichedRun> {
    const run = await created<EnrichedRun>(await launch(agent, body));
    expect((await runEnded(run.id)).error).toBeNull();
    return run;
  }

  /** The refusal of a launch that made no run, no inline agent, and used no upload up. */
  async function refusal(send: Response | Promise<Response>): Promise<unknown> {
    const [ran, inline] = [await db.$count(runs), await db.$count(packages)];
    const response = await send;
    expect(await db.$count(runs)).toBe(ran);
    expect(await db.$count(packages)).toBe(inline);
    return response.json();
  }

  /** The doors that take parameters: what each answers `body`, sent to an agent of `manifest`. */
  const doors: [string, (manifest: object, body: Body) => Response | Promise<Response>, object][] =
    [
      [
        "the launch of an agent",
        async (manifest, body) => launch(await seedAgent(manifest), body),
        REFUSED,
      ],
      [
        "an inline run",
        async (manifest, body) =>
          postJson(ctx, "/api/runs/inline", { manifest, prompt: "Read.", ...body }),
        REFUSED,
      ],
      [
        "the dry run of an inline run",
        async (manifest, body) =>
          postJson(ctx, "/api/runs/inline/validate", { manifest, prompt: "Read.", ...body }),
        REFUSED,
      ],
      [
        "a run of an agent reported from another host",
        async (manifest, body) =>
          remote({ kind: "registry", packageId: await seedAgent(manifest) }, body),
        { status: 400, code: "invalid_input", detail: `document: ${MISSING}` },
      ],
      [
        "an inline run reported from another host",
        (manifest, body) => remote({ kind: "inline", manifest, prompt: "Read." }, body),
        REFUSED,
      ],
    ];
  const remote = (source: Body, body: Body) =>
    postJson(
      ctx,
      "/api/runs/remote",
      { source, spaceId: ctx.defaultSpaceId, ...body },
      { ...authHeaders(ctx), ...RUNNER_PROTOCOL_HEADERS },
    );

  /** A launch is taken; a run reported from another host, which nobody ends here, goes. */
  async function taken(send: Response | Promise<Response>): Promise<void> {
    const response = await send;
    expect(response.ok, await response.clone().text()).toBe(true);
    await db.delete(runs).where(eq(runs.runOrigin, "remote"));
  }

  describe.each(doors)("at the door of %s", (_, send, refused) => {
    it.each<[string, object, unknown[], unknown]>([
      ["a file", FILE, [undefined, null, ""], DATA],
      ["a list of files", FILES, [undefined, null, [], [""]], [DATA]],
    ])("is asked for: %s", async (_, field, empty, document) => {
      for (const none of empty) {
        const input = none === undefined ? {} : { document: none };
        expect(await refusal(send(taking(field), { input }))).toMatchObject(refused);
        await truncatePackages();
      }
      await taken(send(taking(field), { input: { document } }));
    });

    it("is not asked for when it is optional", async () => {
      await taken(send(taking(FILE, { required: [] }), {}));
    });

    it("is asked for beside a message", async () => {
      expect(await refusal(send(taking(FILE), MESSAGE))).toMatchObject(refused);
    });
  });

  /** Lets the next launch of a case seed its agent again. */
  const truncatePackages = () => db.delete(packages).where(eq(packages.orgId, ctx.orgId));

  it("is never the file attached to the message, which stays there to be sent again", async () => {
    const agent = await seedAgent();
    const attached = { message: { text: "Read it", files: [await upload()] } };
    expect(await refusal(launch(agent, attached))).toMatchObject(REFUSED);
    expect(await db.select().from(uploads)).toMatchObject([{ consumedAt: null }]);
    const run = await turn(agent, { ...attached, input: { document: await upload() } });
    expect(run).toMatchObject({
      message: { files: [{ name: "notes.txt" }] },
      input: { document: expect.stringMatching(/^appfile:/) },
      file_counts: { input: 2 },
    });
  });

  it("is a parameter no launch can give, once the space locks it empty", async () => {
    const agent = await seedAgent();
    await lockEmpty(agent);
    expect(await refusal(launch(agent, MESSAGE))).toMatchObject({
      status: 400,
      code: "agent_requires_parameters",
      param: "input",
      detail: expect.stringContaining("`document`, locked with no value in this space"),
    });
    expect(await refusal(launch(agent, {}))).toMatchObject(REFUSED);
  });

  describe("goes without saying", () => {
    it("in a request that continues a run, whose files its agent is given back", async () => {
      const agent = await seedAgent();
      const first = await turn(agent, { ...MESSAGE, input: { document: await upload() } });
      const goingOn = { ...MESSAGE, previous_response_id: first.id };
      const second = await turn(agent, goingOn);
      expect(second.input).toBeNull();
      expect(tasks[1]).toMatch(/notes\.txt.*, given back from an earlier run/);
      // Run again, it continues the same run.
      expect(await turn(agent, { rerun_from: second.id })).toMatchObject({
        previous_response_id: first.id,
        input: null,
      });
      await lockEmpty(agent);
      expect(await turn(agent, goingOn)).toMatchObject({ input: null });
    });

    it("in an inline run that continues another, and in its dry run", async () => {
      const inline = { manifest: taking(FILE), prompt: "Read." };
      const first = await created(
        await postJson(ctx, "/api/runs/inline", { ...inline, input: { document: DATA } }),
      );
      await runEnded(first.id);
      const next = { ...inline, previous_response_id: first.id };
      expect((await postJson(ctx, "/api/runs/inline/validate", next)).status).toBe(200);
      const { id } = await created(await postJson(ctx, "/api/runs/inline", next));
      expect((await runEnded(id)).error).toBeNull();
    });

    it.each([
      ["a reply", "answer", { answers: [{ choices: ["Monthly"] }] }],
      ["a message", "launch", MESSAGE],
    ])("in the answer to a question, by %s", async (_, door, body) => {
      const agent = await seedAgent();
      const { id } = await seedAskingTurn(ctx, agent);
      const answered =
        door === "answer"
          ? postJson(ctx, `/api/runs/${id}/answer`, body)
          : launch(agent, { ...body, previous_response_id: id });
      expect(await created(await answered)).toMatchObject({ previous_response_id: id });
    });
  });

  describe("of a run launched again", () => {
    it("is the one it had, or another", async () => {
      const agent = await seedAgent();
      const first = await turn(agent, { input: { document: await upload() } });
      const again = await turn(agent, { rerun_from: first.id });
      expect(again.input).toEqual(first.input);
      const input = { document: await upload() };
      const other = await turn(agent, { rerun_from: first.id, input });
      expect(other.input).not.toEqual(first.input);
      const emptied = { rerun_from: first.id, input: { document: null } };
      expect(await refusal(launch(agent, emptied))).toMatchObject(REFUSED);
    });

    it("is asked for when it had none", async () => {
      const agent = await seedAgent();
      const { id } = await seedTurn(ctx, agent);
      expect(await refusal(launch(agent, { rerun_from: id }))).toMatchObject(REFUSED);
      const input = { document: await upload() };
      expect(await turn(agent, { rerun_from: id, input })).toMatchObject({
        file_counts: { input: 1 },
      });
    });

    it("cannot be the one it was sent by its content, of which nothing is kept", async () => {
      const agent = await seedAgent();
      const first = await turn(agent, { input: { document: DATA } });
      expect(await refusal(launch(agent, { rerun_from: first.id }))).toMatchObject({
        status: 409,
        code: "rerun_inline_input_unavailable",
        param: "input.document",
      });
    });
  });
});
