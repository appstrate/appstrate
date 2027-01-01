// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for the files of a launch (`resolveRequest`) — the
 * glue that pipes each staged upload straight from the uploads bucket into the
 * run workspace (no full buffer in API memory), writes the files manifest,
 * and rolls the workspace back when a file fails validation.
 *
 * Drives `resolveRequest` directly with a minimal fake Hono context so the
 * run-trigger pipeline (Docker, LLM) is not involved. Real Postgres + FS
 * storage.
 */

import { describe, it, expect, beforeEach, spyOn } from "bun:test";
import type { Context } from "hono";
import { db } from "@appstrate/db/client";
import { packages, uploads, runs, spaceRoles } from "@appstrate/db/schema";
import { eq } from "drizzle-orm";
import { truncateAll } from "../../helpers/db.ts";
import {
  createTestContext,
  createTestUser,
  addOrgMember,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedPackage, seedSpace, seedSpaceMember, seedSpaceRole } from "../../helpers/seed.ts";
import { resolveReplayedRun } from "../../../src/services/replayed-run.ts";
import { requestInputCaller, resolveRequestFiles } from "../../../src/services/request-files.ts";
import { resolveRequest } from "../../../src/services/request-resolution.ts";
import { createFileFromUpload, createFileFromStream } from "../../../src/services/files.ts";
import { _resetCacheForTesting } from "@appstrate/env";
import { downloadRunFileStream } from "../../../src/services/run-workspace-storage.ts";
import { readRunFilesManifest } from "../../helpers/files.ts";
import { requestedAgent } from "../../helpers/requested-agent.ts";
import { processStorageDeletionJobs } from "../../../src/services/storage-deletion.ts";
import * as storage from "@appstrate/db/storage";
import { uploadFile as storagePut, fileExists as storageExists } from "@appstrate/db/storage";
import { ApiError } from "../../../src/lib/errors.ts";
import type { JSONSchemaObject } from "@appstrate/core/form";
import type { AppEnv } from "../../../src/types/index.ts";

const UPLOAD_BUCKET = "uploads";
const PDF_BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a]); // %PDF-1.4\n

const fileSchema: JSONSchemaObject = {
  type: "object",
  properties: {
    doc: { type: "string", format: "uri", contentMediaType: "application/pdf" },
  },
};

/** An upload staged by `ctx`'s user. */
async function seedUpload(
  ctx: TestContext,
  opts: { id: string; bytes: Buffer; mime?: string; sizeOverride?: number; name?: string },
): Promise<void> {
  const storagePath = `${ctx.defaultSpaceId}/${opts.id}/file.pdf`;
  await storagePut(UPLOAD_BUCKET, storagePath, opts.bytes);
  await db.insert(uploads).values({
    id: opts.id,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    createdBy: ctx.user.id,
    storageKey: `${UPLOAD_BUCKET}/${storagePath}`,
    name: opts.name ?? "file.pdf",
    mime: opts.mime ?? "application/pdf",
    size: opts.sizeOverride ?? opts.bytes.length,
    expiresAt: new Date(Date.now() + 900 * 1000),
  });
}

/**
 * Minimal Hono context stub — `requestInputCaller` reads orgId/spaceId and the
 * acting principal (end-user or dashboard user).
 * A principal is ALWAYS present: it is resolved with the strict
 * `getActor`, mirroring the fact that every route reaching it sits behind
 * authentication, and it gates both the file ACL and the staged-upload
 * ownership check. Tests that need a specific owner pass one explicitly.
 */
function fakeCtx(ctx: {
  orgId: string;
  spaceId: string;
  endUser?: { id: string };
  user?: { id: string };
  /** The caller's resolved grants — `runs:read-all` is what widens a run container. */
  permissions?: ReadonlySet<string>;
  /** The caller's org role: with one, the caller reaches its other spaces (`callerReachableSpaces`). */
  orgRole?: string;
}): Context {
  const user = ctx.endUser ? undefined : (ctx.user ?? { id: "usr_input_parser_test" });
  return {
    get: (key: string) =>
      key === "orgId"
        ? ctx.orgId
        : key === "spaceId"
          ? ctx.spaceId
          : key === "space"
            ? { id: ctx.spaceId }
            : key === "endUser"
              ? ctx.endUser
              : key === "user"
                ? user
                : key === "permissions"
                  ? ctx.permissions
                  : key === "orgRole"
                    ? ctx.orgRole
                    : undefined,
    set: () => {},
  } as unknown as Context;
}

/** Run inputs read file content: `files:read` in the file's space. */
const READS_FILES: ReadonlySet<string> = new Set(["files:read"]);
/** Replaying a run asks for a right to read runs. */
const READS_OWN_RUNS: ReadonlySet<string> = new Set(["runs:read"]);
/** A caller that reads every run in the space (space `admin`/`builder`). */
const READS_EVERY_RUN: ReadonlySet<string> = new Set(["files:read", "runs:read-all"]);

const AGENT = "@acme/agent";

/**
 * Insert a minimal prior run of `AGENT` the rerun_from path can resolve. `userId` is
 * the principal that launched it, who may replay it; any other caller needs to
 * read every run and what a run was given (`continuesRun`).
 */
async function seedRun(
  scope: { orgId: string; spaceId: string },
  opts: { id: string; input: Record<string, unknown> | null; userId?: string },
): Promise<void> {
  if ((await db.$count(packages, eq(packages.id, AGENT))) === 0) {
    await seedPackage({ id: AGENT, orgId: scope.orgId });
  }
  await db.insert(runs).values({
    id: opts.id,
    orgId: scope.orgId,
    spaceId: scope.spaceId,
    packageId: AGENT,
    status: "cancelled",
    input: opts.input,
    userId: opts.userId ?? null,
  });
}

/** What the launch does with `rerun_from`: resolve the run, then its input as a fresh one. */
async function parseReplay(
  c: Context<AppEnv>,
  rerunFrom: string,
  runId: string,
  schema: JSONSchemaObject,
  agentPackageId = AGENT,
) {
  const replayed = await resolveReplayedRun(c, rerunFrom, agentPackageId);
  return resolveRequest(
    requestInputCaller(c),
    { input: undefined, replayed },
    runId,
    requestedAgent(schema),
  );
}

describe("resolveRequest — streamed file consume", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  it("streams the upload into the run workspace + writes the manifest", async () => {
    const ctx = await createTestContext({ orgSlug: "org-stream-ok" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const id = "upl_stream_ok_1";
    const storagePath = `${ctx.defaultSpaceId}/${id}/file.pdf`;
    await seedUpload(ctx, { id, bytes: PDF_BYTES });

    const runId = `run_${crypto.randomUUID()}`;
    const result = await resolveRequest(
      requestInputCaller(fakeCtx({ ...scope, user: ctx.user })),
      { input: { doc: `upload://${id}` } },
      runId,
      requestedAgent(fileSchema),
    );

    // Metadata surfaced, no buffer.
    expect(result.uploadedFiles).toHaveLength(1);
    const file = result.uploadedFiles![0]!;
    expect(file).toMatchObject({
      origin: { kind: "field", name: "doc" },
      name: "file.pdf",
      type: "application/pdf",
      size: PDF_BYTES.length,
    });
    expect("buffer" in file).toBe(false);

    // File landed in the run workspace + manifest enumerates it.
    const docStream = await downloadRunFileStream(runId, "file.pdf");
    expect(docStream).not.toBeNull();
    expect(new Uint8Array(await new Response(docStream!).arrayBuffer())).toEqual(
      new Uint8Array(PDF_BYTES),
    );
    const manifest = await readRunFilesManifest(runId);
    expect(manifest?.files).toEqual([
      { name: "file.pdf", workspace_name: "file.pdf", size: PDF_BYTES.length },
    ]);

    // Source upload stamped consumed; its storage object is RETAINED so the
    // same URI stays re-consumable for the post-consume reuse window (#634).
    const [row] = await db.select().from(uploads).where(eq(uploads.id, id)).limit(1);
    expect(row?.consumedAt).not.toBeNull();
    expect(await storageExists(UPLOAD_BUCKET, storagePath)).toBe(true);
  });

  it("rolls the workspace back + releases the claim on a size mismatch", async () => {
    const ctx = await createTestContext({ orgSlug: "org-stream-size" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const id = "upl_stream_size_1";
    // Declared size larger than the bytes actually staged → mismatch at drain.
    await seedUpload(ctx, { id, bytes: PDF_BYTES, sizeOverride: PDF_BYTES.length + 1 });

    const runId = `run_${crypto.randomUUID()}`;
    await expect(
      resolveRequest(
        requestInputCaller(fakeCtx({ ...scope, user: ctx.user })),
        { input: { doc: `upload://${id}` } },
        runId,
        requestedAgent(fileSchema),
      ),
    ).rejects.toMatchObject({ status: 400, param: "input.doc" });

    // Workspace rolled back via the deletion outbox — draining the worker
    // purges any streamed file + manifest (no orphaned object).
    await processStorageDeletionJobs();
    expect(await downloadRunFileStream(runId, "file.pdf")).toBeNull();
    expect(await readRunFilesManifest(runId)).toBeNull();
    // Claim released so the client can re-upload + retry.
    const [row] = await db.select().from(uploads).where(eq(uploads.id, id)).limit(1);
    expect(row?.consumedAt).toBeNull();
  });

  it("aborts mid-stream when an upload overshoots its declared size", async () => {
    const ctx = await createTestContext({ orgSlug: "org-stream-overshoot" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const id = "upl_stream_overshoot_1";
    // Declares 5 bytes but stages ~64 KB — the declared-small / uploaded-huge
    // abuse the early-abort guard exists for. The counter must error the stream
    // before the whole object lands in the run workspace.
    const huge = Buffer.concat([PDF_BYTES, Buffer.alloc(64 * 1024, 0x20)]);
    await seedUpload(ctx, { id, bytes: huge, sizeOverride: 5 });

    const runId = `run_${crypto.randomUUID()}`;
    await expect(
      resolveRequest(
        requestInputCaller(fakeCtx({ ...scope, user: ctx.user })),
        { input: { doc: `upload://${id}` } },
        runId,
        requestedAgent(fileSchema),
      ),
    ).rejects.toMatchObject({ status: 400 });

    // Workspace rolled back, claim released — same guarantees as any rejection
    // (the rollback purge runs through the deletion outbox).
    await processStorageDeletionJobs();
    expect(await downloadRunFileStream(runId, "file.pdf")).toBeNull();
    expect(await readRunFilesManifest(runId)).toBeNull();
    const [row] = await db.select().from(uploads).where(eq(uploads.id, id)).limit(1);
    expect(row?.consumedAt).toBeNull();
  });

  it("rolls the workspace back on a MIME mismatch", async () => {
    const ctx = await createTestContext({ orgSlug: "org-stream-mime" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const id = "upl_stream_mime_1";
    // Declared application/pdf, but the bytes are plain text → magic-byte sniff fails.
    await seedUpload(ctx, {
      id,
      bytes: Buffer.from("not a pdf", "utf-8"),
      mime: "application/pdf",
    });

    const runId = `run_${crypto.randomUUID()}`;
    let thrown: unknown;
    try {
      await resolveRequest(
        requestInputCaller(fakeCtx({ ...scope, user: ctx.user })),
        { input: { doc: `upload://${id}` } },
        runId,
        requestedAgent(fileSchema),
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ApiError);
    expect(thrown).toMatchObject({ status: 400, param: "input.doc" });
    // Rollback purge runs through the deletion outbox — drain it, then gone.
    await processStorageDeletionJobs();
    expect(await downloadRunFileStream(runId, "file.pdf")).toBeNull();
    expect(await readRunFilesManifest(runId)).toBeNull();
  });

  it("rolls the workspace back when the files of the conversation cannot be read", async () => {
    const ctx = await createTestContext({ orgSlug: "org-stream-continued" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const previous = `run_${crypto.randomUUID()}`;
    await seedRun(scope, { id: previous, input: null, userId: ctx.user.id });
    await createFileFromStream(scope, previous, { userId: ctx.user.id, endUserId: null }, null, {
      name: "out.pdf",
      mime: "application/pdf",
      body: new Blob([PDF_BYTES]).stream(),
    });
    await seedUpload(ctx, { id: "upl_stream_continued_1", bytes: PDF_BYTES });

    const runId = `run_${crypto.randomUUID()}`;
    await expect(
      resolveRequestFiles(
        {
          ...requestInputCaller(fakeCtx({ ...scope, user: ctx.user })),
          resolveFiles: () => Promise.reject(new Error("unreadable")),
        },
        runId,
        [
          {
            origin: { kind: "field", name: "doc" },
            uri: "upload://upl_stream_continued_1",
            kind: "upload",
          },
        ],
        {
          isReplay: false,
          continuation: {
            exchangeId: previous,
            turns: [
              {
                runId: previous,
                status: "success",
                abandoned: false,
                modelId: null,
                modelCredentialId: null,
                fileValues: [],
              },
            ],
          },
        },
      ),
    ).rejects.toThrow("unreadable");

    await processStorageDeletionJobs();
    expect(await downloadRunFileStream(runId, "file.pdf")).toBeNull();
  });

  describe("a request whose parameters are refused", () => {
    const inputSchema: JSONSchemaObject = {
      ...fileSchema,
      properties: { ...fileSchema.properties, pages: { type: "integer" } },
    };
    const PARAMETERS_REFUSED = {
      status: 400,
      code: "validation_failed",
      fieldErrors: [{ field: "input.pages", code: "invalid_input" }],
    };

    it("consumes no upload and streams nothing", async () => {
      const ctx = await createTestContext({ orgSlug: "org-refused-params" });
      const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      const id = "upl_refused_params_1";
      await seedUpload(ctx, { id, bytes: PDF_BYTES });

      const runId = `run_${crypto.randomUUID()}`;
      await expect(
        resolveRequest(
          requestInputCaller(fakeCtx({ ...scope, user: ctx.user })),
          { input: { doc: `upload://${id}`, pages: "many" } },
          runId,
          requestedAgent(inputSchema),
        ),
      ).rejects.toMatchObject(PARAMETERS_REFUSED);

      const [row] = await db.select().from(uploads).where(eq(uploads.id, id)).limit(1);
      expect(row?.consumedAt).toBeNull();
      expect(await downloadRunFileStream(runId, "file.pdf")).toBeNull();
    });

    it("is told of them first when its file is wrong too", async () => {
      const ctx = await createTestContext({ orgSlug: "org-refused-both" });
      const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };

      for (const doc of ["appfile://file_00000000-0000-0000-0000-000000000000", "not-a-file"]) {
        await expect(
          resolveRequest(
            requestInputCaller(fakeCtx({ ...scope, user: ctx.user, permissions: READS_FILES })),
            { input: { doc, pages: "many" } },
            `run_${crypto.randomUUID()}`,
            requestedAgent(inputSchema),
          ),
        ).rejects.toMatchObject(PARAMETERS_REFUSED);
      }
    });
  });
});

describe("resolveRequest — appfile:// cross-actor ACL (S2)", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  async function seedRunningRun(
    scope: { orgId: string; spaceId: string },
    id: string,
    userId: string,
  ): Promise<void> {
    await db.insert(runs).values({
      id,
      orgId: scope.orgId,
      spaceId: scope.spaceId,
      packageId: null,
      status: "running",
      userId,
    });
  }

  it("member B cannot deliver member A's user_upload into their own run (404)", async () => {
    const ctx = await createTestContext({ orgSlug: "org-s2-upload" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const memberB = await createTestUser({ email: "b@s2.test" });
    await addOrgMember(ctx.orgId, memberB.id, "member");

    // Member A (ctx.user) materializes a run-contained user_upload.
    const runId = `run_${crypto.randomUUID()}`;
    await seedRunningRun(scope, runId, ctx.user.id);
    await seedUpload(ctx, { id: "upl_s2_up", bytes: PDF_BYTES });
    const docA = await createFileFromUpload(scope, { type: "user", id: ctx.user.id }, "upl_s2_up", {
      runId,
    });

    // Member B references A's private upload — the run is A's, so the container
    // ACL already answers not-found, and the creator-only gate would too.
    const newRunId = `run_${crypto.randomUUID()}`;
    await expect(
      resolveRequest(
        requestInputCaller(
          fakeCtx({ ...scope, user: { id: memberB.id }, permissions: READS_FILES }),
        ),
        { input: { doc: `appfile://${docA.id}` } },
        newRunId,
        requestedAgent(fileSchema),
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("a caller who reads every run cannot deliver another's user_upload either (404)", async () => {
    const ctx = await createTestContext({ orgSlug: "org-s2-reads-all" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const memberB = await createTestUser({ email: "b3@s2.test" });
    await addOrgMember(ctx.orgId, memberB.id, "member");
    const runId = `run_${crypto.randomUUID()}`;
    await seedRunningRun(scope, runId, ctx.user.id);
    await seedUpload(ctx, { id: "upl_s2_all", bytes: PDF_BYTES });
    const docA = await createFileFromUpload(
      scope,
      { type: "user", id: ctx.user.id },
      "upl_s2_all",
      { runId },
    );

    await expect(
      resolveRequest(
        requestInputCaller(
          fakeCtx({ ...scope, user: { id: memberB.id }, permissions: READS_EVERY_RUN }),
        ),
        { input: { doc: `appfile://${docA.id}` } },
        `run_${crypto.randomUUID()}`,
        requestedAgent(fileSchema),
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("member A CAN resolve their own user_upload", async () => {
    const ctx = await createTestContext({ orgSlug: "org-s2-own" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const runId = `run_${crypto.randomUUID()}`;
    await seedRunningRun(scope, runId, ctx.user.id);
    await seedUpload(ctx, { id: "upl_s2_own", bytes: PDF_BYTES });
    const docA = await createFileFromUpload(
      scope,
      { type: "user", id: ctx.user.id },
      "upl_s2_own",
      { runId },
    );

    const newRunId = `run_${crypto.randomUUID()}`;
    const result = await resolveRequest(
      requestInputCaller(
        fakeCtx({ ...scope, user: { id: ctx.user.id }, permissions: READS_FILES }),
      ),
      { input: { doc: `appfile://${docA.id}` } },
      newRunId,
      requestedAgent(fileSchema),
    );
    expect(result.uploadedFiles).toHaveLength(1);
  });

  it("member B CAN resolve an agent_output of a run they can see (chaining, D6)", async () => {
    const ctx = await createTestContext({ orgSlug: "org-s2-out" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const memberB = await createTestUser({ email: "b2@s2.test" });
    await addOrgMember(ctx.orgId, memberB.id, "member");

    const runId = `run_${crypto.randomUUID()}`;
    await seedRunningRun(scope, runId, ctx.user.id);
    const { row: agentDoc } = await createFileFromStream(
      scope,
      runId,
      { userId: ctx.user.id, endUserId: null },
      null,
      { name: "out.pdf", mime: "application/pdf", body: new Blob([PDF_BYTES]).stream() },
    );

    const newRunId = `run_${crypto.randomUUID()}`;
    const result = await resolveRequest(
      // The output hangs off A's run: B chains it by reading that run, which is
      // `runs:read-all`. The output itself is freely chainable from there (D6).
      requestInputCaller(
        fakeCtx({ ...scope, user: { id: memberB.id }, permissions: READS_EVERY_RUN }),
      ),
      { input: { doc: `appfile://${agentDoc.id}` } },
      newRunId,
      requestedAgent(fileSchema),
    );
    expect(result.uploadedFiles).toHaveLength(1);
  });
});

describe("resolveRequest — rerun_from (#634)", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  it("replays a cancelled run's upload:// input — re-consumed, rewritten to appfile://", async () => {
    const ctx = await createTestContext({ orgSlug: "org-rerun-ok" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const id = "upl_rerun_ok_1";
    await seedUpload(ctx, { id, bytes: PDF_BYTES });

    // A prior run persisted an upload:// input (legacy / pre-materialization);
    // the upload stays re-consumable within its reuse window.
    const priorRunId = `run_${crypto.randomUUID()}`;
    await seedRun(scope, { id: priorRunId, input: { doc: `upload://${id}` }, userId: ctx.user.id });

    const newRunId = `run_${crypto.randomUUID()}`;
    const result = await parseReplay(
      fakeCtx({ ...scope, user: ctx.user, permissions: READS_OWN_RUNS }),
      priorRunId,
      newRunId,
      fileSchema,
    );

    // upload:// stays replayable (backward compat) — re-consumed into the new
    // workspace and rewritten to a durable appfile:// reference (with a pending
    // materialization the run pipeline commits once the run row exists).
    expect(result.uploadedFiles).toHaveLength(1);
    expect(result.uploadedFiles![0]).toMatchObject({
      origin: { kind: "field", name: "doc" },
      name: "file.pdf",
      size: PDF_BYTES.length,
    });
    expect(result.input!.doc as string).toStartWith("appfile://file_");
    expect(result.pendingFiles).toHaveLength(1);
    // The replayed file landed in the NEW run's workspace.
    const docStream = await downloadRunFileStream(newRunId, "file.pdf");
    expect(docStream).not.toBeNull();
    expect(new Uint8Array(await new Response(docStream!).arrayBuffer())).toEqual(
      new Uint8Array(PDF_BYTES),
    );
  });

  it("resolves an appfile:// input into the run workspace; 404 cross-org and cross-space", async () => {
    const ctx = await createTestContext({ orgSlug: "org-docref" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const actor = { type: "user" as const, id: ctx.user.id };

    // Materialize a durable file from a staged upload on a run.
    const id = "upl_docref_1";
    await seedUpload(ctx, { id, bytes: PDF_BYTES });
    const runId = `run_${crypto.randomUUID()}`;
    await db.insert(runs).values({
      id: runId,
      orgId: scope.orgId,
      spaceId: scope.spaceId,
      status: "running",
      userId: ctx.user.id,
    });
    const doc = await createFileFromUpload(scope, actor, id, { runId });

    // A new run references it by appfile:// — resolved into the new workspace.
    const newRunId = `run_${crypto.randomUUID()}`;
    const result = await resolveRequest(
      requestInputCaller(
        fakeCtx({ ...scope, user: { id: ctx.user.id }, permissions: READS_FILES }),
      ),
      { input: { doc: `appfile://${doc.id}` } },
      newRunId,
      requestedAgent(fileSchema),
    );
    expect(result.uploadedFiles).toHaveLength(1);
    expect(result.pendingFiles).toBeUndefined(); // appfile:// is not re-materialized
    const docStream = await downloadRunFileStream(newRunId, "file.pdf");
    expect(docStream).not.toBeNull();
    expect(new Uint8Array(await new Response(docStream!).arrayBuffer())).toEqual(
      new Uint8Array(PDF_BYTES),
    );

    // Cross-org: another org's run cannot resolve the file → 404.
    const other = await createTestContext({ orgSlug: "org-docref-other" });
    await expect(
      resolveRequest(
        requestInputCaller(
          fakeCtx({
            orgId: other.orgId,
            spaceId: other.defaultSpaceId,
            user: { id: other.user.id },
            permissions: READS_FILES,
          }),
        ),
        { input: { doc: `appfile://${doc.id}` } },
        `run_${crypto.randomUUID()}`,
        requestedAgent(fileSchema),
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Cross-space: same org, foreign space id → 404.
    await expect(
      resolveRequest(
        requestInputCaller(
          fakeCtx({
            orgId: ctx.orgId,
            spaceId: "spc_not_this_one",
            user: { id: ctx.user.id },
            permissions: READS_FILES,
          }),
        ),
        { input: { doc: `appfile://${doc.id}` } },
        `run_${crypto.randomUUID()}`,
        requestedAgent(fileSchema),
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("rejects an over-quota upload input synchronously (403) BEFORE the run is created", async () => {
    const ctx = await createTestContext({ orgSlug: "org-docquota" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const id = "upl_docquota_1";
    await seedUpload(ctx, { id, bytes: PDF_BYTES });

    // Quota below the upload's declared size → the pre-flight
    // rejects with 403 before any streaming (and, in the route, before createRun).
    const prev = process.env.ORG_STORAGE_QUOTA_BYTES;
    process.env.ORG_STORAGE_QUOTA_BYTES = String(PDF_BYTES.length - 1);
    _resetCacheForTesting();
    try {
      await expect(
        resolveRequest(
          requestInputCaller(fakeCtx({ ...scope, user: { id: ctx.user.id } })),
          { input: { doc: `upload://${id}` } },
          `run_${crypto.randomUUID()}`,
          requestedAgent(fileSchema),
        ),
      ).rejects.toMatchObject({ status: 403, code: "storage_limit_exceeded" });
      // The upload was never consumed (rejected pre-stream) and no file exists.
      const [uploadRow] = await db.select().from(uploads).where(eq(uploads.id, id));
      expect(uploadRow!.consumedAt).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.ORG_STORAGE_QUOTA_BYTES;
      else process.env.ORG_STORAGE_QUOTA_BYTES = prev;
      _resetCacheForTesting();
    }
  });

  it("hides another tenant's run behind not-found (RBAC)", async () => {
    const owner = await createTestContext({ orgSlug: "org-rerun-owner" });
    const other = await createTestContext({ orgSlug: "org-rerun-other" });
    const priorRunId = `run_${crypto.randomUUID()}`;
    await seedRun(
      { orgId: owner.orgId, spaceId: owner.defaultSpaceId },
      { id: priorRunId, input: { doc: "upload://upl_whatever1" }, userId: owner.user.id },
    );

    await expect(
      parseReplay(
        fakeCtx({
          orgId: other.orgId,
          spaceId: other.defaultSpaceId,
          user: owner.user,
          permissions: READS_OWN_RUNS,
        }),
        priorRunId,
        `run_${crypto.randomUUID()}`,
        fileSchema,
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("rejects replaying a different agent's run with 409 rerun_agent_mismatch", async () => {
    const ctx = await createTestContext({ orgSlug: "org-rerun-agent" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const priorRunId = `run_${crypto.randomUUID()}`;
    await seedRun(scope, { id: priorRunId, input: {}, userId: ctx.user.id });

    await expect(
      parseReplay(
        fakeCtx({ ...scope, user: ctx.user, permissions: READS_OWN_RUNS }),
        priorRunId,
        `run_${crypto.randomUUID()}`,
        fileSchema,
        "@acme/another-agent",
      ),
    ).rejects.toMatchObject({ status: 409, code: "rerun_agent_mismatch" });
  });

  it("end-users cannot replay runs that are not their own", async () => {
    const ctx = await createTestContext({ orgSlug: "org-rerun-eu" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const priorRunId = `run_${crypto.randomUUID()}`;
    // Prior run has no end-user → an end-user caller must not see it.
    await seedRun(scope, { id: priorRunId, input: {} });

    await expect(
      parseReplay(
        fakeCtx({ ...scope, endUser: { id: "eu_someone" }, permissions: READS_OWN_RUNS }),
        priorRunId,
        `run_${crypto.randomUUID()}`,
        fileSchema,
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("reports 410 when the replayed upload's reuse window has elapsed", async () => {
    const ctx = await createTestContext({ orgSlug: "org-rerun-gone" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const id = "upl_rerun_gone_1";
    await seedUpload(ctx, { id, bytes: PDF_BYTES });
    const priorRunId = `run_${crypto.randomUUID()}`;
    await seedRun(scope, { id: priorRunId, input: { doc: `upload://${id}` }, userId: ctx.user.id });
    // The upload was consumed long ago — past the 24h reuse window.
    await db
      .update(uploads)
      .set({ consumedAt: new Date(Date.now() - 25 * 60 * 60 * 1000) })
      .where(eq(uploads.id, id));

    await expect(
      parseReplay(
        fakeCtx({ ...scope, user: ctx.user, permissions: READS_OWN_RUNS }),
        priorRunId,
        `run_${crypto.randomUUID()}`,
        fileSchema,
      ),
    ).rejects.toMatchObject({ status: 410 });
  });

  it("rejects replaying materialized inline data: inputs with 409 rerun_inline_input_unavailable", async () => {
    const ctx = await createTestContext({ orgSlug: "org-rerun-inline" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };

    // The prior run's persisted input holds the payload-stripped marker the
    // consume path writes in place of inline bytes (empty payload + `name`
    // param). Pre-fix, replaying it walked into parseDataUri and surfaced a
    // misleading 400 "data: URI payload is empty".
    const priorRunId = `run_${crypto.randomUUID()}`;
    await seedRun(scope, {
      id: priorRunId,
      input: { doc: "data:application/pdf;name=report.pdf;base64," },
      userId: ctx.user.id,
    });

    await expect(
      parseReplay(
        fakeCtx({ ...scope, user: ctx.user, permissions: READS_OWN_RUNS }),
        priorRunId,
        `run_${crypto.randomUUID()}`,
        fileSchema,
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "rerun_inline_input_unavailable",
      param: "input.doc",
    });
  });

  it("a fresh (non-rerun) empty inline payload still surfaces the plain 400", async () => {
    // Marker detection is rerun-only — a direct request carrying an
    // empty-payload data URI keeps today's invalid_request contract.
    const ctx = await createTestContext({ orgSlug: "org-rerun-fresh" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };

    await expect(
      resolveRequest(
        requestInputCaller(fakeCtx(scope)),
        { input: { doc: "data:application/pdf;name=report.pdf;base64," } },
        `run_${crypto.randomUUID()}`,
        requestedAgent(fileSchema),
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("replays a run with null input as no input (collapsed to undefined)", async () => {
    const ctx = await createTestContext({ orgSlug: "org-rerun-null" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const priorRunId = `run_${crypto.randomUUID()}`;
    await seedRun(scope, { id: priorRunId, input: null, userId: ctx.user.id });

    const result = await parseReplay(
      fakeCtx({ ...scope, user: ctx.user, permissions: READS_OWN_RUNS }),
      priorRunId,
      `run_${crypto.randomUUID()}`,
      // No file fields required — empty input passes an empty schema.
      { type: "object", properties: {} },
    );
    // An effectively-empty replayed input collapses to `undefined` so it
    // persists as SQL NULL, matching a fresh input-less trigger.
    expect(result.input).toBeUndefined();
    expect(result.uploadedFiles).toBeUndefined();
  });

  it("replays an appfile:// input of another space under the caller's grant there", async () => {
    const ctx = await createTestContext({ orgSlug: "org-rerun-cross" });
    const member = await createTestUser({ email: "m@rerun-cross.test" });
    await addOrgMember(ctx.orgId, member.id, "member");
    const spaceA = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const spaceB = { orgId: ctx.orgId, spaceId: (await seedSpace({ orgId: ctx.orgId })).id };
    // The member's own output in A, given to a run in B that is then replayed.
    const producer = `run_${crypto.randomUUID()}`;
    await seedRun(spaceA, { id: producer, input: null, userId: member.id });
    const { row } = await createFileFromStream(
      spaceA,
      producer,
      { userId: member.id, endUserId: null },
      null,
      { name: "out.pdf", mime: "application/pdf", body: new Blob([PDF_BYTES]).stream() },
    );
    const priorRunId = `run_${crypto.randomUUID()}`;
    await seedRun(spaceB, {
      id: priorRunId,
      input: { doc: `appfile://${row.id}` },
      userId: member.id,
    });
    const rerun = () =>
      parseReplay(
        fakeCtx({
          ...spaceB,
          user: { id: member.id },
          orgRole: "member",
          permissions: READS_OWN_RUNS,
        }),
        priorRunId,
        `run_${crypto.randomUUID()}`,
        fileSchema,
      );

    // In A the member reads runs, not files: the replay is refused like a missing file.
    const role = await seedSpaceRole({ orgId: ctx.orgId, permissions: ["runs:read"] });
    await seedSpaceMember({
      spaceId: ctx.defaultSpaceId,
      userId: member.id,
      presetRole: null,
      customRoleId: role.id,
    });
    await expect(rerun()).rejects.toMatchObject({ status: 404 });

    await db
      .update(spaceRoles)
      .set({ permissions: ["runs:read", "files:read"] })
      .where(eq(spaceRoles.id, role.id));
    const result = await rerun();
    expect(result.uploadedFiles).toHaveLength(1);
    expect(result.consumedFiles).toEqual([{ id: row.id, spaceId: row.spaceId }]);
  });
});

describe("resolveRequest — several files in one request", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  const arrayFileSchema: JSONSchemaObject = {
    type: "object",
    properties: {
      docs: {
        type: "array",
        items: { type: "string", format: "uri", contentMediaType: "application/pdf" },
        maxItems: 5,
      },
    },
  };

  it("gives colliding upload/file/inline inputs unique workspace names, preserving display names", async () => {
    const ctx = await createTestContext({ orgSlug: "org-collide" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const actor = { type: "user" as const, id: ctx.user.id };

    // An upload named report.pdf.
    const uploadId = "upl_collide_1";
    await seedUpload(ctx, { id: uploadId, bytes: PDF_BYTES, name: "report.pdf" });

    // A durable agent_output file ALSO named report.pdf.
    const producerRunId = `run_${crypto.randomUUID()}`;
    await db.insert(runs).values({
      id: producerRunId,
      orgId: scope.orgId,
      spaceId: scope.spaceId,
      status: "running",
      userId: ctx.user.id,
    });
    const { row: doc } = await createFileFromStream(
      scope,
      producerRunId,
      { userId: ctx.user.id, endUserId: null },
      null,
      { name: "report.pdf", mime: "application/pdf", body: new Blob([PDF_BYTES]).stream() },
    );

    // An inline file ALSO named report.pdf.
    const inlineUri = `data:application/pdf;name=report.pdf;base64,${PDF_BYTES.toString("base64")}`;

    const runId = `run_${crypto.randomUUID()}`;
    const result = await resolveRequest(
      requestInputCaller(fakeCtx({ ...scope, user: { id: actor.id }, permissions: READS_FILES })),
      { input: { docs: [`upload://${uploadId}`, `appfile://${doc.id}`, inlineUri] } },
      runId,
      requestedAgent(arrayFileSchema),
    );

    // All three files surfaced, all keeping their human display name.
    expect(result.uploadedFiles).toHaveLength(3);
    expect(result.uploadedFiles!.every((f) => f.name === "report.pdf")).toBe(true);

    // The manifest served to the container carries three UNIQUE workspace names,
    // display names preserved — no silent overwrite.
    const manifest = await readRunFilesManifest(runId);
    expect(manifest?.files).toHaveLength(3);
    expect(manifest!.files.map((d) => d.name)).toEqual(["report.pdf", "report.pdf", "report.pdf"]);
    const workspaceNames = manifest!.files.map((d) => d.workspace_name);
    expect(new Set(workspaceNames).size).toBe(3);
    expect(workspaceNames).toEqual(["report.pdf", "report-2.pdf", "report-3.pdf"]);

    // Each file is independently fetchable at its own workspace name.
    for (const name of workspaceNames) {
      const stream = await downloadRunFileStream(runId, name);
      expect(stream).not.toBeNull();
      expect(new Uint8Array(await new Response(stream!).arrayBuffer())).toEqual(
        new Uint8Array(PDF_BYTES),
      );
    }
  });

  // Two of each kind, alike in nothing but a name two of them share, the stored ones asked for in
  // another order than they were made: a file that took anything of another would show.
  it("gives each its own name, address, type, size and bytes", async () => {
    const ctx = await createTestContext({ orgSlug: "org-mixed" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const producer = `run_${crypto.randomUUID()}`;
    await seedRun(scope, { id: producer, input: null, userId: ctx.user.id });
    const store = async (name: string, mime: string, bytes: Buffer) => {
      const attribution = { userId: ctx.user.id, endUserId: null };
      const file = { name, mime, body: new Blob([bytes]).stream() };
      const { row } = await createFileFromStream(scope, producer, attribution, null, file);
      return `appfile://${row.id}`;
    };
    const csv = Buffer.from("a;b");
    const notes = Buffer.from("uploaded notes");
    const json = Buffer.from('{"inline":true}');
    const markdown = Buffer.from("# A report in the storage");
    const xml = Buffer.from("<stored/>");
    await seedUpload(ctx, { id: "upl_mixed_csv", bytes: csv, mime: "text/csv", name: "Été.csv" });
    await seedUpload(ctx, {
      id: "upl_mixed_notes",
      bytes: notes,
      mime: "text/plain",
      name: "notes.txt",
    });
    const config = await store("config.xml", "application/xml", xml);
    const report = await store("report.md", "text/markdown", markdown);
    const { agent } = requestedAgent(arrayFileSchema);
    const _meta = { "dev.appstrate/interaction": { message: { attachments: true } } };

    const runId = `run_${crypto.randomUUID()}`;
    const result = await resolveRequest(
      requestInputCaller(fakeCtx({ ...scope, user: ctx.user, permissions: READS_FILES })),
      {
        input: {
          docs: [
            `data:application/pdf;base64,${PDF_BYTES.toString("base64")}`,
            "upload://upl_mixed_csv",
          ],
        },
        message: {
          files: [
            report,
            `data:application/json;name=notes.txt;base64,${json.toString("base64")}`,
            "upload://upl_mixed_notes",
          ],
        },
        contextFiles: [config],
      },
      runId,
      { agent: { ...agent, manifest: { ...agent.manifest, _meta } } },
    );

    const docs = { kind: "field", name: "docs" } as const;
    const message = { kind: "message" } as const;
    const context = { kind: "context" } as const;
    const placed = [
      [docs, "Été.csv", "Ete.csv", "text/csv", csv],
      [message, "notes.txt", "notes.txt", "text/plain", notes],
      [docs, "docs-0.pdf", "docs-0.pdf", "application/pdf", PDF_BYTES],
      [message, "notes.txt", "notes-2.txt", "application/json", json],
      [message, "report.md", "report.md", "text/markdown", markdown],
      [context, "config.xml", "config.xml", "application/xml", xml],
    ] as const;
    expect(result.uploadedFiles).toEqual(
      placed.map(([origin, name, workspaceName, type, { length: size }]) => ({
        origin,
        name,
        workspaceName,
        type,
        size,
      })),
    );
    for (const [, , workspaceName, , bytes] of placed) {
      const stream = await downloadRunFileStream(runId, workspaceName);
      expect(await new Response(stream!).bytes()).toEqual(new Uint8Array(bytes));
    }

    const madeOf = (id: string) =>
      `appfile://${result.pendingFiles!.find(({ uploadId }) => uploadId === id)!.fileId}`;
    expect(result.input).toEqual({
      docs: ["data:application/pdf;name=docs-0.pdf;base64,", madeOf("upl_mixed_csv")],
    });
    const inlineJson = "data:application/json;name=notes-2.txt;base64,";
    expect(
      result.message!.files!.map(({ uri, name, mime_type, size }) => [uri, name, mime_type, size]),
    ).toEqual([
      [report, "report.md", "text/markdown", markdown.length],
      [inlineJson, "notes.txt", "application/json", json.length],
      [madeOf("upl_mixed_notes"), "notes.txt", "text/plain", notes.length],
    ]);
  });

  it("makes a file of its own for each place that names the same upload", async () => {
    const ctx = await createTestContext({ orgSlug: "org-named-twice" });
    await seedUpload(ctx, { id: "upl_named_twice", bytes: PDF_BYTES });
    const uri = "upload://upl_named_twice";

    const result = await resolveRequest(
      requestInputCaller(
        fakeCtx({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId, user: ctx.user }),
      ),
      { input: { docs: [uri, uri] } },
      `run_${crypto.randomUUID()}`,
      requestedAgent(arrayFileSchema),
    );

    const made = result.pendingFiles!.map(({ fileId }) => `appfile://${fileId}`);
    expect(new Set(made).size).toBe(2);
    expect(result.input).toEqual({ docs: made });
  });

  it("leaves nothing of one still being written when another is refused", async () => {
    const ctx = await createTestContext({ orgSlug: "org-under-way" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const id = "upl_under_way_1";
    await seedUpload(ctx, { id, bytes: PDF_BYTES });
    // Refused at once: its content is missing.
    await storage.deleteFile(UPLOAD_BUCKET, `${ctx.defaultSpaceId}/${id}/file.pdf`);
    const { uploadStream } = storage;
    const write = spyOn(storage, "uploadStream").mockImplementation(async (...args) => {
      await Bun.sleep(100);
      return uploadStream(...args);
    });

    const runId = `run_${crypto.randomUUID()}`;
    try {
      await expect(
        resolveRequest(
          requestInputCaller(fakeCtx({ ...scope, user: ctx.user })),
          { input: { docs: ["data:text/plain;name=note.txt;base64,aGk=", `upload://${id}`] } },
          runId,
          requestedAgent(arrayFileSchema),
        ),
      ).rejects.toMatchObject({ status: 400, param: "input.docs" });
      await processStorageDeletionJobs();
      // Over already, unless the refusal left it going.
      await write.mock.results[0]!.value;
    } finally {
      write.mockRestore();
    }
    expect(await downloadRunFileStream(runId, "note.txt")).toBeNull();
  });
});
