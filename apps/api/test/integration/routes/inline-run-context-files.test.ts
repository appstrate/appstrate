// SPDX-License-Identifier: Apache-2.0

/**
 * The files an inline run is given for context (`context_files`): where a refused one is said to be,
 * what the run records of them and who reads it, and what the runs that follow it are given back.
 * Launched through the routes, each loop in this process.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq, isNotNull } from "drizzle-orm";
import { fileLinks, files, packages, runs, uploads } from "@appstrate/db/schema";
import { fileUri, parseFileUri } from "@appstrate/core/file-uri";
import type { EnrichedRun } from "@appstrate/shared-types";
import { cleanupExpiredFiles, createFileFromStream } from "../../../src/services/files.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import type { AgentManifest } from "../../../src/types/index.ts";
import { getTestApp } from "../../helpers/app.ts";
import {
  authHeaders,
  createTestContext,
  memberHolding,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedAskingTurn, seedTurn } from "../../helpers/conversation-fixtures.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { inlineAgentManifest } from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import {
  created,
  postJson,
  runEnded,
  scriptedRuns,
  scriptModel,
  seedScriptedModel,
  taskOf,
} from "../../helpers/scripted-model.ts";
import { seedInlineAgent, seedUnreachableSpace, seedUpload } from "../../helpers/seed.ts";

const app = getTestApp();

const FILE = { type: "string", format: "uri", contentMediaType: "text/plain" };

/** An inline run that takes files with its message, in a field and in a list. */
const manifestWith = (properties: Record<string, unknown>) => ({
  ...inlineAgentManifest(),
  input: { schema: { type: "object", properties } },
  _meta: { "dev.appstrate/interaction": { message: { attachments: true } } },
});

describe("the context files of an inline run", () => {
  let ctx: TestContext;
  let bodies: string[];
  let restoreSystemPackages: () => void;
  scriptedRuns(() => restoreSystemPackages());

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "contextfiles" });
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    bodies = [];
    scriptModel(async (body) => {
      bodies.push(body);
      return "Done.";
    });
  });

  const launch = (body: Record<string, unknown>, path = "/api/runs/inline") =>
    postJson(ctx, path, { manifest: inlineAgentManifest(), prompt: "Compile.", ...body });

  /** A run from its launch to its end: its row, and the message it gave the model. */
  async function ended(response: Response) {
    const { id } = await created(response);
    const row = await runEnded(id);
    expect(row.error).toBeNull();
    return { row, task: taskOf(bodies.at(-1)!) };
  }

  /** The address of a file that a run of `by` published in `spaceId`. */
  async function published(name: string, by = ctx, spaceId = by.defaultSpaceId): Promise<string> {
    const scope = { orgId: by.orgId, spaceId };
    const runId = `run_${crypto.randomUUID()}`;
    await db
      .insert(runs)
      .values({ id: runId, ...scope, packageId: null, status: "success", userId: by.user.id });
    const { row } = await createFileFromStream(
      scope,
      runId,
      { userId: by.user.id, endUserId: null },
      null,
      { name, mime: "text/plain", body: new Blob([name]).stream() },
    );
    return fileUri(row.id);
  }

  const get = async <T>(path: string, headers = authHeaders(ctx)): Promise<T> => {
    const response = await app.request(path, { headers });
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as T;
  };
  const listed = async (runId: string) =>
    (await get<{ data: { uri: string }[] }>(`/api/files?runId=${runId}`)).data.map(
      ({ uri }) => uri,
    );
  const linked = async (runId: string) =>
    (await db.select().from(fileLinks).where(eq(fileLinks.consumerRunId, runId))).map(
      ({ fileId }) => fileUri(fileId),
    );
  const manifestOf = async (packageId: string | null) =>
    (await db.select().from(packages).where(eq(packages.id, packageId!)))[0]!.draftManifest;

  describe("a refused file", () => {
    const manifest = manifestWith({ report: FILE, reports: { type: "array", items: FILE } });
    const PLACES: Record<string, (uri: string) => Record<string, unknown>> = {
      "message.files": (uri) => ({ message: { text: "Read.", files: [uri] } }),
      "input.report": (uri) => ({ input: { report: uri } }),
      "input.reports": (uri) => ({ input: { reports: [uri] } }),
      context_files: (uri) => ({ context_files: [uri] }),
    };

    /** `uri`, refused in each of `places` before anything is written. */
    async function expectRefused(
      uri: string,
      refusal: { status: number; code: string },
      places = Object.keys(PLACES),
    ) {
      const before = await db.$count(runs);
      for (const place of places) {
        const response = await launch({ manifest, ...PLACES[place]!(uri) });
        const body = (await response.json()) as { status: number; code: string; param: string };
        expect(body, place).toMatchObject({ ...refusal, param: place });
      }
      expect(await db.$count(runs)).toBe(before);
      expect(await db.$count(packages, eq(packages.ephemeral, true))).toBe(0);
      expect(await db.$count(uploads, isNotNull(uploads.consumedAt))).toBe(0);
    }
    const MISSING = { status: 404, code: "not_found" };

    it("is said to be where the request names it, whatever keeps it from its caller", async () => {
      await expectRefused("appfile://file_00000000-0000-0000-0000-000000000000", MISSING);
      const other = await createTestContext({ orgSlug: "contextfilesother" });
      await expectRefused(await published("theirs.txt", other), MISSING);
      const closed = await seedUnreachableSpace(ctx.orgId);
      await expectRefused(await published("closed.txt", ctx, closed), MISSING);
      const expired = await published("expired.txt");
      await db.update(files).set({ expiresAt: new Date(0) });
      await cleanupExpiredFiles();
      await expectRefused(expired, MISSING);
    });

    it("is said so for an upload too, which only a message and a field take", async () => {
      const taking = ["message.files", "input.report", "input.reports"];
      await expectRefused("upload://upl_00000000", MISSING, taking);
      const other = await createTestContext({ orgSlug: "contextfilesother" });
      await expectRefused(await seedUpload(other, { name: "a.txt", text: "a" }), MISSING, taking);
      const upload = await seedUpload(ctx, { name: "a.txt", text: "a" });
      await expectRefused(upload, { status: 400, code: "invalid_request" }, ["context_files"]);
      await db.update(uploads).set({ expiresAt: new Date(0) });
      await expectRefused(upload, { status: 410, code: "upload_expired" }, taking);
    });

    it("is refused by the dry run when its address is of another form", async () => {
      const asked = { context_files: ["upload://upl_00000000"] };
      const response = await launch(asked, "/api/runs/inline/validate");
      expect(await response.json()).toMatchObject({ status: 400, param: "context_files" });
    });
  });

  it("are recorded once each apart from its input, its manifest as its caller sent it", async () => {
    const facts = await published("facts.txt");
    // A field of the author's own, whatever it is called.
    const manifest = manifestWith({ _context_files: { type: "array", items: FILE } });
    const own = await published("own.txt");
    const sent = {
      manifest,
      prompt: `Compile ${facts}.`,
      input: { _context_files: [own] },
      context_files: [facts, facts],
    };
    expect(await (await launch(sent, "/api/runs/inline/validate")).json()).toMatchObject({
      valid: true,
    });
    const { row, task } = await ended(await launch(sent));
    expect(row).toMatchObject({ input: { _context_files: [own] }, contextFiles: [facts] });
    expect(await manifestOf(row.packageId)).toEqual(manifest);
    expect((await linked(row.id)).sort()).toEqual([own, facts].sort());
    expect(task).toMatch(/^- \*\*own\.txt\*\* .*→ `[^`]+`, given for `_context_files`$/m);
    expect(task).toMatch(/^- \*\*facts\.txt\*\* .*→ `[^`]+`$/m);

    const path = `/api/runs/${row.id}`;
    const read = {
      input: { _context_files: [own] },
      context_files: [facts],
      file_counts: { input: 2, output: 0 },
    };
    // Whoever reads an inline run reads all it was given.
    const reader = await memberHolding(ctx, ["runs:read", "runs:read-all"]);
    for (const headers of [authHeaders(ctx), authHeaders(reader)]) {
      expect(await get<EnrichedRun>(path, headers)).toMatchObject(read);
    }
    const { data } = await get<{ data: unknown[] }>("/api/runs?fields=context_files");
    expect(data).toContainEqual({ id: row.id, context_files: [facts] });
    expect((await listed(row.id)).sort()).toEqual([own, facts].sort());
  });

  it("are replayed by no door: an inline run is launched again as a new one", async () => {
    const { row } = await ended(await launch({ context_files: [await published("facts.txt")] }));
    const again = await postJson(ctx, `/api/agents/${row.packageId}/run`, { rerun_from: row.id });
    expect(again.status).toBe(404);
    expect((await launch({ rerun_from: row.id })).status).toBe(400);
  });

  describe.each([
    [
      "recorded apart from its input",
      (uri: string) => ({ manifest: inlineAgentManifest(), input: null, contextFiles: [uri] }),
    ],
    [
      "that a run launched before holds among its parameters",
      (uri: string) => ({
        manifest: manifestWith({
          _context_files: { type: "array", items: { ...FILE, contentMediaType: "*/*" } },
        }),
        input: { _context_files: [uri] },
        contextFiles: null,
      }),
    ],
  ])("%s", (_form, given) => {
    /** A run as its launch leaves it, the link of its file included. */
    async function seedGiven(seed: typeof seedTurn) {
      const facts = await published("facts.txt");
      const { manifest, ...row } = given(facts);
      const packageId = await seedInlineAgent({
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        manifest: manifest as unknown as AgentManifest,
        prompt: "Compile.",
      });
      const run = await seed(ctx, packageId, row);
      const fileId = parseFileUri(facts)!;
      await db.insert(fileLinks).values({ fileId, consumerRunId: run.id, orgId: ctx.orgId });
      return { facts, row, run };
    }

    /** The run that follows holds the files again, and records none as its own. */
    async function expectGivenBack(response: Response, facts: string) {
      const { row, task } = await ended(response);
      expect(row).toMatchObject({ input: null, contextFiles: null });
      expect(await linked(row.id)).toEqual([facts]);
      expect(task).toMatch(/^- \*\*facts\.txt\*\* .*→ `[^`]+`, given back from an earlier run$/m);
      const { file_counts } = await get<EnrichedRun>(`/api/runs/${row.id}`);
      expect(file_counts.input).toBe(0);
      expect(await manifestOf(row.packageId)).not.toHaveProperty("input");
    }

    it("are read, counted and listed", async () => {
      const { facts, row, run } = await seedGiven(seedTurn);
      expect(await get<EnrichedRun>(`/api/runs/${run.id}`)).toMatchObject({
        input: row.input,
        context_files: row.contextFiles,
        file_counts: { input: 1, output: 0 },
      });
      expect(await listed(run.id)).toEqual([facts]);
    });

    it("are given back to the run that continues it", async () => {
      const { facts, run } = await seedGiven(seedTurn);
      await expectGivenBack(await launch({ previous_response_id: run.id }), facts);
    });

    it("are given back to the run that answers it", async () => {
      const { facts, run } = await seedGiven(seedAskingTurn);
      const answer = { answers: [{ choices: ["Monthly"] }] };
      await expectGivenBack(await postJson(ctx, `/api/runs/${run.id}/answer`, answer), facts);
    });
  });
});
