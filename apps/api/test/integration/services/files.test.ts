// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for the files service + routes (tier0, FS storage):
 *
 *  - `createFileFromUpload` materialization: durable row + bucket object +
 *    org byte-counter increment + sha256 + audit trail.
 *  - `resolveFileAcrossSpaces` container ACL: same-space OK, cross-org / cross-space
 *    404, end-user guard.
 *  - Routes: metadata, proxy-stream content download, list + filter, delete by
 *    creator vs admin vs neither.
 *  - GC sweep (expired only) and run-delete FK cascade.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  files,
  fileLinks,
  organizations,
  runs,
  uploads,
  auditEvents,
  chatSessions,
  storageDeletionJobs,
} from "@appstrate/db/schema";
import { uploadStream, downloadStream, listObjects } from "@appstrate/db/storage";
import { _resetCacheForTesting } from "@appstrate/env";
import type { Actor } from "@appstrate/connect";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import {
  createTestContext,
  createTestUser,
  addOrgMember,
  memberContext,
  authHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedEndUser, seedApiKey, seedPackage, seedSpace } from "../../helpers/seed.ts";
import { createUpload } from "../../../src/services/uploads.ts";
import {
  createRun as createRunState,
  deletePackageRuns,
} from "../../../src/services/state/runs.ts";
import {
  createFileFromUpload,
  createFileFromStream,
  resolveFileAcrossSpaces,
  materializeRunUploads,
  cleanupExpiredFiles,
  fileGcJob,
  detachOrDeleteContainedFiles,
  reconcileOrgFileBytes,
  setOrgFileStorageLimit,
  deleteFile,
  listFilesForActor,
  readChatAttachment,
  readStoredFileBytes,
  resolveChatAttachment,
  resolveFilesAcrossSpaces,
  FILES_BUCKET,
} from "../../../src/services/files.ts";
import { processStorageDeletionJobs } from "../../../src/services/storage-deletion.ts";
import { prepareAndExecuteRun } from "../../../src/services/run-pipeline.ts";
import { loadModulesFromInstances, resetModules } from "../../../src/lib/modules/module-loader.ts";
import type { AgentManifest } from "../../../src/types/index.ts";
import { listFilesIn } from "../../helpers/files.ts";
import { statementsOf } from "../../helpers/query-plans.ts";
import { restoreDiscoveredModules } from "../../helpers/test-modules.ts";
import { inlineAgentManifest, seedDefaultOrgModel } from "../../helpers/run-connection-fixtures.ts";
import { runTranscript } from "../../helpers/transcript.ts";
import { deleteEndUser } from "../../../src/services/end-users.ts";

/** Run `fn` with an env var temporarily overridden (cache reset around it). */
async function withEnv(key: string, value: string, fn: () => Promise<void>): Promise<void> {
  const prev = process.env[key];
  process.env[key] = value;
  _resetCacheForTesting();
  try {
    await fn();
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
    _resetCacheForTesting();
  }
}

const app = getTestApp();

/**
 * The permission set of a member who may read the whole space's runs. The
 * gallery's run-contained arm inherits run visibility (`runs:read-all` vs
 * ownership), so a case about the FILTER rather than about who owns the run
 * hands the service this set — the same one an org owner or a space `admin`
 * carries into the route.
 */
const READS_EVERY_RUN: ReadonlySet<string> = new Set(["runs:read-all"]);

/** The counterpart set: a member holding no grant beyond the resource itself. */
const NO_GRANTS: ReadonlySet<string> = new Set();

/** Resolve `fileId` in `scope`'s space under `permissions` (plus the `files:read` every read asks). */
const resolveInSpace = (
  scope: { orgId: string; spaceId: string },
  actor: Actor,
  fileId: string,
  permissions: ReadonlySet<string>,
  opts: { creatorCanManage?: boolean } = {},
) =>
  resolveFileAcrossSpaces(
    scope.orgId,
    actor,
    fileId,
    { grants: [{ spaceId: scope.spaceId, permissions: new Set([...permissions, "files:read"]) }] },
    opts,
  );

/** Stage an upload row + write its bytes into the uploads bucket (FS). */
async function stageUpload(
  scope: { orgId: string; spaceId: string },
  owner: string | { endUserId: string },
  name: string,
  bytes: Uint8Array,
  mime = "text/plain",
): Promise<string> {
  const up = await createUpload({
    orgId: scope.orgId,
    spaceId: scope.spaceId,
    ...(typeof owner === "string" ? { createdBy: owner } : { createdBy: null, ...owner }),
    name,
    size: bytes.byteLength,
    mime,
  });
  const [row] = await db
    .select({ storageKey: uploads.storageKey })
    .from(uploads)
    .where(eq(uploads.id, up.id));
  const [bucket, ...rest] = row!.storageKey.split("/");
  await uploadStream(bucket!, rest.join("/"), new Blob([bytes]).stream(), { exclusive: true });
  return up.id;
}

/**
 * The member every seeded run is attributed to unless a case says otherwise.
 * Every live launch path carries an actor (D-A1b) and a run-contained file
 * inherits its run's read-ACL, so an actor-less fixture run would be a file
 * only a `runs:read-all` holder could resolve — not what these cases are about.
 */
let runOwner: string;

/** Seed a minimal run row in the given scope, attributed to {@link runOwner}. */
async function seedRunRow(
  scope: { orgId: string; spaceId: string },
  extra: {
    userId?: string;
    endUserId?: string;
    input?: Record<string, unknown>;
    packageId?: string;
    chatSessionId?: string;
  } = {},
): Promise<string> {
  const id = `run_${crypto.randomUUID()}`;
  await db.insert(runs).values({
    id,
    orgId: scope.orgId,
    spaceId: scope.spaceId,
    status: "running",
    userId: extra.userId ?? (extra.endUserId ? null : runOwner),
    endUserId: extra.endUserId ?? null,
    packageId: extra.packageId ?? null,
    originChatSessionId: extra.chatSessionId ?? null,
    input: extra.input ?? null,
    runOrigin: "platform",
    startedAt: new Date(),
  });
  return id;
}

/**
 * Move a seeded run to a terminal status.
 *
 * `seedRunRow` seeds `running` (the state a file is published from), but
 * `deletePackageRuns` refuses a package that still has an active run — it holds
 * the per-org run-admission advisory lock and re-counts inside its transaction,
 * so it can no longer delete a run out from under a live container. Tests that
 * exercise the file teardown therefore end the run first, which is also what
 * production does: the sidecar's last publications land around the terminal
 * transition, not after the runs are gone.
 */
async function endRun(runId: string): Promise<void> {
  await db
    .update(runs)
    .set({ status: "success", completedAt: new Date() })
    .where(eq(runs.id, runId));
}

async function orgBytesUsed(orgId: string): Promise<number> {
  const [org] = await db
    .select({ used: organizations.filesBytesUsed })
    .from(organizations)
    .where(eq(organizations.id, orgId));
  return org!.used;
}

async function fileObjectKeys(prefix?: string): Promise<string[]> {
  const keys: string[] = [];
  for await (const object of listObjects("files", prefix)) keys.push(object.key);
  return keys.sort();
}

/** Publish an `agent_output` from a run's streaming channel (Phase 2). */
function publishStream(
  scope: { orgId: string; spaceId: string },
  runId: string,
  name: string,
  content: string,
  attribution: { userId: string | null; endUserId: string | null } = {
    userId: null,
    endUserId: null,
  },
  mime = "text/plain",
) {
  const bytes = new TextEncoder().encode(content);
  return createFileFromStream(scope, runId, attribution, null, {
    name,
    mime,
    body: new Blob([bytes]).stream(),
  });
}

describe("files service + routes", () => {
  let ctx: TestContext;
  let scope: { orgId: string; spaceId: string };
  let userActor: Actor;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "docsorg" });
    scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    userActor = { type: "user", id: ctx.user.id };
    runOwner = ctx.user.id;
  });

  /**
   * Headers for a key that reads every run in the space and holds no
   * `files:delete`. Since a run-contained file inherits its run's read-ACL,
   * this is the principal that reaches the per-file grant on the lifecycle
   * routes without owning the run or having created the file.
   */
  async function supervisingKeyHeaders(): Promise<Record<string, string>> {
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["files:read", "runs:read-all"],
    });
    return { Authorization: `Bearer ${key.rawKey}`, "X-Space-Id": ctx.defaultSpaceId };
  }

  it("materializes an upload into a durable file (row + object + quota + audit)", async () => {
    const bytes = new TextEncoder().encode("hello durable file");
    const expectedSha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const uploadId = await stageUpload(scope, ctx.user.id, "notes.txt", bytes);
    const runId = await seedRunRow(scope);

    const doc = await createFileFromUpload(
      scope,
      userActor,
      uploadId,
      { runId },
      {
        packageId: "@scope/agent",
      },
    );

    expect(doc.purpose).toBe("user_upload");
    expect(doc.runId).toBe(runId);
    expect(doc.userId).toBe(ctx.user.id);
    expect(doc.endUserId).toBeNull();
    expect(doc.packageId).toBe("@scope/agent");
    expect(doc.size).toBe(bytes.byteLength);
    expect(doc.sha256).toBe(expectedSha);
    expect(doc.storageKey.startsWith(`${FILES_BUCKET}/`)).toBe(true);

    // Bucket object exists.
    const [bucket, ...rest] = doc.storageKey.split("/");
    const stream = await downloadStream(bucket!, rest.join("/"));
    expect(stream).not.toBeNull();
    const stored = new Uint8Array(await new Response(stream!).arrayBuffer());
    expect(stored).toEqual(bytes);

    // Org counter incremented + audit trail.
    expect(await orgBytesUsed(ctx.orgId)).toBe(bytes.byteLength);
    const audit = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "file.created"), eq(auditEvents.resourceId, doc.id)));
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actorId).toBe(ctx.user.id);
  });

  it("enforces the container ACL: cross-org and cross-space resolve to null", async () => {
    const bytes = new TextEncoder().encode("scoped");
    const uploadId = await stageUpload(scope, ctx.user.id, "s.txt", bytes);
    const runId = await seedRunRow(scope);
    const doc = await createFileFromUpload(scope, userActor, uploadId, { runId });

    // Same space: resolvable, downloadable by its creator.
    const ok = await resolveInSpace(scope, userActor, doc.id, NO_GRANTS);
    expect(ok?.row.id).toBe(doc.id);
    expect(ok?.capabilities.download).toBe(true);

    // Cross-org (different org scope): 404.
    const other = await createTestContext({ orgSlug: "otherorg" });
    const crossOrg = await resolveInSpace(
      { orgId: other.orgId, spaceId: other.defaultSpaceId },
      userActor,
      doc.id,
      NO_GRANTS,
    );
    expect(crossOrg).toBeNull();

    // Cross-space (same org, foreign space id): 404.
    const crossSpace = await resolveInSpace(
      { orgId: ctx.orgId, spaceId: "spc_does_not_exist" },
      userActor,
      doc.id,
      NO_GRANTS,
    );
    expect(crossSpace).toBeNull();
  });

  // The case above proves the ACL on `resolveFileAcrossSpaces` (the DETAIL read). The
  // LIST is a separate query with its own `eq(files.spaceId, scope.spaceId)`
  // term, and a member's visibility arm for run-contained files is deliberately
  // org-wide — so that one predicate is the entire space boundary of the
  // gallery. Drop it and every run's output in the org lists in every space,
  // while the detail route keeps 404ing and hides it.
  it("does not list a file from another space of the same org", async () => {
    const bytes = new TextEncoder().encode("space A only");
    const uploadId = await stageUpload(scope, ctx.user.id, "a.txt", bytes);
    const runId = await seedRunRow(scope);
    const doc = await createFileFromUpload(scope, userActor, uploadId, { runId });

    const spaceB = await seedSpace({ orgId: ctx.orgId, name: "Files Space B" });
    const fromB = await listFilesIn(
      { orgId: ctx.orgId, spaceId: spaceB.id },
      userActor,
      {},
      NO_GRANTS,
    );
    expect(fromB.data.map((d) => d.id)).not.toContain(doc.id);

    // Control: the same actor, the same org, the owning space — listed. So the
    // absence above is the space predicate, not the visibility arms.
    const fromA = await listFilesIn(scope, userActor, {}, NO_GRANTS);
    expect(fromA.data.map((d) => d.id)).toContain(doc.id);
  });

  it("end-user only sees files on their own runs", async () => {
    const euOwner = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
    const euOther = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
    const ownerActor: Actor = { type: "end_user", id: euOwner.id };

    const bytes = new TextEncoder().encode("end-user doc");
    const uploadId = await stageUpload(scope, { endUserId: euOwner.id }, "eu.txt", bytes);
    const runId = await seedRunRow(scope, { endUserId: euOwner.id });
    const doc = await createFileFromUpload(scope, ownerActor, uploadId, { runId });

    // Owner end-user resolves + downloads (creator).
    const asOwner = await resolveInSpace(scope, ownerActor, doc.id, NO_GRANTS);
    expect(asOwner?.row.id).toBe(doc.id);
    expect(asOwner?.capabilities.download).toBe(true);

    // A different end-user cannot see it at all.
    const asOther = await resolveInSpace(
      scope,
      { type: "end_user", id: euOther.id },
      doc.id,
      NO_GRANTS,
    );
    expect(asOther).toBeNull();

    // A dashboard user (member) reaches an end-user's run only with
    // `runs:read-all` — and even then cannot download an upload it did not
    // create (the per-file grant is a separate layer).
    expect(await resolveInSpace(scope, userActor, doc.id, NO_GRANTS)).toBeNull();
    const asSupervisor = await resolveInSpace(scope, userActor, doc.id, READS_EVERY_RUN);
    expect(asSupervisor?.row.id).toBe(doc.id);
    expect(asSupervisor?.capabilities.download).toBe(false);
  });

  it("GET /:id returns metadata and /content proxy-streams the bytes", async () => {
    const bytes = new TextEncoder().encode("download me");
    const uploadId = await stageUpload(scope, ctx.user.id, "dl.txt", bytes);
    const runId = await seedRunRow(scope);
    const doc = await createFileFromUpload(scope, userActor, uploadId, { runId });

    const meta = await app.request(`/api/files/${doc.id}`, { headers: authHeaders(ctx) });
    expect(meta.status).toBe(200);
    const dto = (await meta.json()) as {
      id: string;
      capabilities: { download: boolean };
      uri: string;
    };
    expect(dto.id).toBe(doc.id);
    expect(dto.uri).toBe(`appfile://${doc.id}`);
    expect(dto.capabilities.download).toBe(true);

    const content = await app.request(`/api/files/${doc.id}/content`, {
      headers: authHeaders(ctx),
    });
    expect(content.status).toBe(200);
    expect(content.headers.get("content-disposition")).toContain("attachment");
    // S3: the proxy stream must forbid content-type sniffing.
    expect(content.headers.get("x-content-type-options")).toBe("nosniff");
    // RFC 9530 representation digest — present because the creator has the
    // `metadata` capability. `sha-256=:<base64>:` of the stored bytes.
    const expectedB64 = Buffer.from(doc.sha256, "hex").toString("base64");
    expect(content.headers.get("repr-digest")).toBe(`sha-256=:${expectedB64}:`);
    const body = new Uint8Array(await content.arrayBuffer());
    expect(body).toEqual(bytes);

    // Unknown id → 404.
    const missing = await app.request(`/api/files/file_missing123/content`, {
      headers: authHeaders(ctx),
    });
    expect(missing.status).toBe(404);
  });

  it("lists files with the runId filter and hides other end-users' rows", async () => {
    const runA = await seedRunRow(scope);
    const runB = await seedRunRow(scope);
    const upA = await stageUpload(scope, ctx.user.id, "a.txt", new TextEncoder().encode("aaa"));
    const upB = await stageUpload(scope, ctx.user.id, "b.txt", new TextEncoder().encode("bbbb"));
    const docA = await createFileFromUpload(scope, userActor, upA, { runId: runA });
    await createFileFromUpload(scope, userActor, upB, { runId: runB });

    const all = await app.request("/api/files", { headers: authHeaders(ctx) });
    expect(all.status).toBe(200);
    const list = (await all.json()) as { data: { id: string }[] };
    expect(list.data.length).toBe(2);

    const filtered = await app.request(`/api/files?runId=${runA}`, {
      headers: authHeaders(ctx),
    });
    const flist = (await filtered.json()) as { data: Record<string, unknown>[] };
    expect(flist.data.map((d) => d.id)).toEqual([docA.id]);
    expect(flist.data[0]!.runId).toBe(runA);
    expect(flist.data[0]).not.toHaveProperty("run_id");

    // An undeclared filter name is a 400 naming it — never a silently
    // unfiltered listing of every run's files.
    const undeclared = await app.request(`/api/files?run_id=${runA}`, {
      headers: authHeaders(ctx),
    });
    expect(undeclared.status).toBe(400);
    expect(await undeclared.json()).toMatchObject({ code: "invalid_request", param: "run_id" });
  });

  it("searches the complete file collection by name before pagination", async () => {
    const runId = await seedRunRow(scope);
    // A published file copies its run's attribution (`getRunAttribution`), and a
    // member without `runs:read-all` only reads the rows attributed to them.
    const attribution = { userId: ctx.user.id, endUserId: null };
    const matching = await publishStream(
      scope,
      runId,
      "Quarterly Forecast.pdf",
      "forecast",
      attribution,
    );
    await publishStream(scope, runId, "Meeting notes.txt", "notes", attribution);

    const page = await listFilesIn(scope, userActor, { search: "FORECAST", limit: 1 }, NO_GRANTS);
    expect(page.data.map((file) => file.id)).toEqual([matching.row.id]);
    expect(page.hasMore).toBe(false);

    const response = await app.request("/api/files?q=quarterly&limit=1", {
      headers: authHeaders(ctx),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Array<{ id: string }>; hasMore: boolean };
    expect(body.data.map((file) => file.id)).toEqual([matching.row.id]);
    expect(body.hasMore).toBe(false);

    const invalid = await app.request(`/api/files?q=${"x".repeat(201)}`, {
      headers: authHeaders(ctx),
    });
    expect(invalid.status).toBe(400);
  });

  it("run_id filter returns produced outputs AND input files referenced in runs.input", async () => {
    // docA: a chat-session user_upload consumed by the run as input (its own
    // container is the chat session, so runId is NULL — it would be missed by a
    // plain `files.run_id = run` filter).
    const sessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({
      id: sessionId,
      orgId: ctx.orgId,
      userId: ctx.user.id,
    });
    const upA = await stageUpload(scope, ctx.user.id, "in.txt", new TextEncoder().encode("input"));
    const docA = await createFileFromUpload(scope, userActor, upA, {
      chatSessionId: sessionId,
    });

    // The run references docA in its persisted input and produces docB.
    const runId = await seedRunRow(scope, { input: { file: `appfile://${docA.id}` } });
    const { row: docB } = await publishStream(scope, runId, "out.txt", "produced");

    // A consumed input is read by id in its own space, which asks `files:read` there.
    const page = await listFilesIn(
      scope,
      userActor,
      { runIds: [runId] },
      new Set([...READS_EVERY_RUN, "files:read"]),
    );
    const ids = page.data.map((d) => d.id);
    expect(ids).toContain(docA.id); // consumed input
    expect(ids).toContain(docB.id); // produced output
  });

  it("run_id filter with no input refs returns only produced files (unchanged behavior)", async () => {
    const runId = await seedRunRow(scope);
    const { row: docB } = await publishStream(scope, runId, "out.txt", "produced");
    // A file on a different run must never bleed into the filter.
    const otherRun = await seedRunRow(scope);
    await publishStream(scope, otherRun, "other.txt", "other");

    const page = await listFilesIn(scope, userActor, { runIds: [runId] }, READS_EVERY_RUN);
    expect(page.data.map((d) => d.id)).toEqual([docB.id]);
  });

  it("run_id filter finds file refs nested in objects and arrays", async () => {
    const sessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({
      id: sessionId,
      orgId: ctx.orgId,
      userId: ctx.user.id,
    });
    const upA = await stageUpload(scope, ctx.user.id, "n.txt", new TextEncoder().encode("nested"));
    const docA = await createFileFromUpload(scope, userActor, upA, {
      chatSessionId: sessionId,
    });

    const runId = await seedRunRow(scope, { input: { a: { b: [`appfile://${docA.id}`] } } });
    // The launcher reads its run's files as their container, `runs:read` or not.
    const page = await listFilesIn(scope, userActor, { runIds: [runId] }, new Set(["files:read"]));
    expect(page.data.map((d) => d.id)).toContain(docA.id);
    // Without `files:read` in its space, an input is as absent as a missing one.
    expect((await listFilesIn(scope, userActor, { runIds: [runId] }, NO_GRANTS)).data).toEqual([]);
  });

  it("run_id filter lists nothing of a run to a member who neither launched it nor reads every run", async () => {
    const member = await createTestUser({ email: "nonlauncher@list.test" });
    await addOrgMember(ctx.orgId, member.id, "member");
    const memberActor: Actor = { type: "user", id: member.id };
    // The member's own file, readable by them on its own, so only the run gate can hide it.
    const ownUpload = await stageUpload(
      scope,
      member.id,
      "own.txt",
      new TextEncoder().encode("own"),
    );
    const memberSession = `chs_${crypto.randomUUID()}`;
    await db
      .insert(chatSessions)
      .values({ id: memberSession, orgId: ctx.orgId, userId: member.id });
    const ownFile = await createFileFromUpload(scope, memberActor, ownUpload, {
      chatSessionId: memberSession,
    });
    const runId = await seedRunRow(scope, { input: { file: `appfile://${ownFile.id}` } });
    // A launch upload (`upload://` materialized into the run's container) and an output.
    const launchUpload = await stageUpload(
      scope,
      ctx.user.id,
      "l.txt",
      new TextEncoder().encode("l"),
    );
    const launchFile = await createFileFromUpload(scope, userActor, launchUpload, { runId });
    const { row: output } = await publishStream(scope, runId, "out.txt", "produced");

    const readsOwnRuns = new Set(["files:read", "runs:read"]);
    expect((await listFilesIn(scope, memberActor, { runIds: [runId] }, readsOwnRuns)).data).toEqual(
      [],
    );
    // `runs:read-all` reads the run: its launch upload, output and the member's input.
    const supervising = await listFilesIn(
      scope,
      memberActor,
      { runIds: [runId] },
      new Set([...READS_EVERY_RUN, "files:read"]),
    );
    expect(supervising.data.map((d) => d.id).sort()).toEqual(
      [ownFile.id, launchFile.id, output.id].sort(),
    );
  });

  it("a file ref in input that belongs to another org is not returned (org scope holds)", async () => {
    // A durable file in a DIFFERENT org.
    const other = await createTestContext({ orgSlug: "otherorg2" });
    const otherScope = { orgId: other.orgId, spaceId: other.defaultSpaceId };
    const otherActor: Actor = { type: "user", id: other.user.id };
    const otherRun = await seedRunRow(otherScope);
    const upX = await stageUpload(
      otherScope,
      other.user.id,
      "x.txt",
      new TextEncoder().encode("x"),
    );
    const foreign = await createFileFromUpload(otherScope, otherActor, upX, {
      runId: otherRun,
    });

    // Our run references the foreign file id in its input — the id resolves,
    // but the files query is org-scoped, so it must not surface it.
    const runId = await seedRunRow(scope, { input: { file: `appfile://${foreign.id}` } });
    const { row: docB } = await publishStream(scope, runId, "out.txt", "produced");

    const page = await listFilesIn(scope, userActor, { runIds: [runId] }, READS_EVERY_RUN);
    const ids = page.data.map((d) => d.id);
    expect(ids).toContain(docB.id);
    expect(ids).not.toContain(foreign.id);
  });

  it("a nonexistent file ref in input is simply absent (no error)", async () => {
    const missingUri = `appfile://file_${crypto.randomUUID()}`;
    const runId = await seedRunRow(scope, { input: { file: missingUri } });
    const { row: docB } = await publishStream(scope, runId, "out.txt", "produced");

    const page = await listFilesIn(scope, userActor, { runIds: [runId] }, READS_EVERY_RUN);
    expect(page.data.map((d) => d.id)).toEqual([docB.id]);
  });

  it("lists the complete private chat context without parsing messages", async () => {
    const sessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({
      id: sessionId,
      orgId: ctx.orgId,
      userId: ctx.user.id,
    });

    const directUpload = await stageUpload(
      scope,
      ctx.user.id,
      "brief.txt",
      new TextEncoder().encode("brief"),
    );
    const direct = await createFileFromUpload(scope, userActor, directUpload, {
      chatSessionId: sessionId,
    });

    const conversationRun = await seedRunRow(scope, { chatSessionId: sessionId });
    const { row: produced } = await publishStream(scope, conversationRun, "result.txt", "result");

    const sourceRun = await seedRunRow(scope);
    const { row: consumed } = await publishStream(scope, sourceRun, "source.txt", "source");
    await db.insert(fileLinks).values({
      fileId: consumed.id,
      consumerRunId: conversationRun,
      orgId: ctx.orgId,
    });

    const page = await listFilesIn(
      scope,
      userActor,
      { contextChatSessionId: sessionId },
      READS_EVERY_RUN,
    );
    expect(new Set(page.data.map((file) => file.id))).toEqual(
      new Set([direct.id, produced.id, consumed.id]),
    );

    const response = await app.request(
      `/api/files?context_chat_session_id=${encodeURIComponent(sessionId)}`,
      { headers: authHeaders(ctx) },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Array<{ id: string }> };
    expect(new Set(body.data.map((file) => file.id))).toEqual(
      new Set([direct.id, produced.id, consumed.id]),
    );
  });

  it("lists a conversation's files only in the space they belong to", async () => {
    // A file belongs to the space it was created in, so the SAME user asking
    // for the conversation's files from another space resolves nothing.
    const sessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({
      id: sessionId,
      orgId: ctx.orgId,
      userId: ctx.user.id,
    });
    const upload = await stageUpload(
      scope,
      ctx.user.id,
      "scoped.txt",
      new TextEncoder().encode("scoped"),
    );
    const file = await createFileFromUpload(scope, userActor, upload, {
      chatSessionId: sessionId,
    });

    const own = await listFilesIn(scope, userActor, { contextChatSessionId: sessionId }, NO_GRANTS);
    expect(own.data.map((d) => d.id)).toEqual([file.id]);

    const otherSpace = await seedSpace({ orgId: ctx.orgId });
    const fromOther = await listFilesIn(
      { orgId: ctx.orgId, spaceId: otherSpace.id },
      userActor,
      { contextChatSessionId: sessionId },
      NO_GRANTS,
    );
    expect(fromOther.data).toEqual([]);
  });

  it("does not reveal another member's conversation context", async () => {
    const other = await createTestUser({ email: "other-chat-owner@docs.test" });
    await addOrgMember(ctx.orgId, other.id, "member");
    const sessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({
      id: sessionId,
      orgId: ctx.orgId,
      userId: other.id,
    });
    const runId = await seedRunRow(scope, { chatSessionId: sessionId });
    await publishStream(scope, runId, "private-context.txt", "context");

    const page = await listFilesIn(
      scope,
      userActor,
      { contextChatSessionId: sessionId },
      NO_GRANTS,
    );
    expect(page.data).toEqual([]);
  });

  it("DELETE allowed for creator and for admin, forbidden otherwise", async () => {
    // A member (no files:delete) who creates a file.
    const member = await memberContext(ctx, "member");
    const memberActor: Actor = { type: "user", id: member.user.id };
    const memberHeaders = authHeaders(member);

    // A second member, neither the creator nor a reader of the member's run.
    const strangerHeaders = authHeaders(await memberContext(ctx, "member"));
    // A principal that DOES read the run but holds no `files:delete` — the
    // combination that exercises the per-file grant on this route now that the
    // container ACL answers first for everyone else.
    const supervisorHeaders = await supervisingKeyHeaders();

    const runId = await seedRunRow(scope, { userId: member.user.id });

    const makeDoc = async () => {
      const up = await stageUpload(
        scope,
        member.user.id,
        "m.txt",
        new TextEncoder().encode("member"),
      );
      return createFileFromUpload(scope, memberActor, up, { runId });
    };

    // Stranger (member, not creator, may not read the run) → 404: the
    // container ACL answers before the per-file grant is ever consulted.
    const doc1 = await makeDoc();
    const hidden = await app.request(`/api/files/${doc1.id}`, {
      method: "DELETE",
      headers: strangerHeaders,
    });
    expect(hidden.status).toBe(404);

    // Reads the run, holds no grant, did not create the file → 403.
    const forbid = await app.request(`/api/files/${doc1.id}`, {
      method: "DELETE",
      headers: supervisorHeaders,
    });
    expect(forbid.status).toBe(403);

    // Creator (member) → 204, row gone, quota decremented.
    const usedBefore = await orgBytesUsed(ctx.orgId);
    const byCreator = await app.request(`/api/files/${doc1.id}`, {
      method: "DELETE",
      headers: memberHeaders,
    });
    expect(byCreator.status).toBe(204);
    const [gone] = await db.select().from(files).where(eq(files.id, doc1.id));
    expect(gone).toBeUndefined();
    expect(await orgBytesUsed(ctx.orgId)).toBe(usedBefore - doc1.size);

    // Admin/owner (ctx.user) deletes a member's file via files:delete.
    const doc2 = await makeDoc();
    const byAdmin = await app.request(`/api/files/${doc2.id}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(byAdmin.status).toBe(204);
  });

  it("an API key does not inherit its creator's ownership right over their files", async () => {
    // The file's creator is `ctx.user` — the very identity the key authenticates
    // as. Its lifecycle right must not travel through a key whose scopes never
    // asked for `files:delete` (RBAC spec §7.1).
    const runId = await seedRunRow(scope);
    const soon = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    const makeOwnDoc = async () => {
      const up = await stageUpload(scope, ctx.user.id, "own.txt", new TextEncoder().encode("own"));
      const doc = await createFileFromUpload(scope, userActor, up, { runId });
      await db.update(files).set({ expiresAt: soon }).where(eq(files.id, doc.id));
      return doc;
    };
    const keyHeaders = async (scopes: string[]) => {
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes,
      });
      return { Authorization: `Bearer ${key.rawKey}`, "X-Space-Id": ctx.defaultSpaceId };
    };

    const scoped = await keyHeaders(["files:read"]);
    const doc1 = await makeOwnDoc();

    // The key READS its creator's file (`files:read` is granted)...
    const read = await app.request(`/api/files/${doc1.id}`, { headers: scoped });
    expect(read.status).toBe(200);
    // ...and the DTO says so: no lifecycle affordance on this credential.
    const dto = (await read.json()) as { capabilities: { keep: boolean; delete: boolean } };
    expect(dto.capabilities.delete).toBe(false);
    expect(dto.capabilities.keep).toBe(false);

    // ...but it neither deletes it nor pins it against the expiry GC.
    const del = await app.request(`/api/files/${doc1.id}`, { method: "DELETE", headers: scoped });
    expect(del.status).toBe(403);
    const keep = await app.request(`/api/files/${doc1.id}/keep`, {
      method: "POST",
      headers: scoped,
    });
    expect(keep.status).toBe(403);
    const [survivor] = await db.select().from(files).where(eq(files.id, doc1.id));
    expect(survivor!.expiresAt).not.toBeNull();

    // A key that DOES carry the scope keeps both rights.
    const full = await keyHeaders(["files:read", "files:delete"]);
    const doc2 = await makeOwnDoc();
    const kept = await app.request(`/api/files/${doc2.id}/keep`, { method: "POST", headers: full });
    expect(kept.status).toBe(200);
    const doc3 = await makeOwnDoc();
    const deleted = await app.request(`/api/files/${doc3.id}`, {
      method: "DELETE",
      headers: full,
    });
    expect(deleted.status).toBe(204);
  });

  it("DELETE returns file_in_use while a consumer run references the file", async () => {
    const producerRun = await seedRunRow(scope);
    const { row: doc } = await publishStream(scope, producerRun, "shared.txt", "shared");
    const consumerRun = await seedRunRow(scope);
    await db
      .insert(fileLinks)
      .values({ fileId: doc.id, consumerRunId: consumerRun, orgId: ctx.orgId });

    const blocked = await app.request(`/api/files/${doc.id}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(blocked.status).toBe(409);
    expect(((await blocked.json()) as { code?: string }).code).toBe("file_in_use");
    expect((await db.select().from(files).where(eq(files.id, doc.id))).length).toBe(1);

    await db.delete(runs).where(eq(runs.id, consumerRun));
    const deleted = await app.request(`/api/files/${doc.id}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(deleted.status).toBe(204);
  });

  it("POST /:id/keep clears the expiry for creator and admin, forbidden otherwise", async () => {
    // A member (no files:delete) who creates a file.
    const member = await memberContext(ctx, "member");
    const memberActor: Actor = { type: "user", id: member.user.id };
    const memberHeaders = authHeaders(member);

    // A second member, neither the creator nor a reader of the member's run.
    const strangerHeaders = authHeaders(await memberContext(ctx, "member"));
    // Reads every run, holds no `files:delete` — see the DELETE case.
    const supervisorHeaders = await supervisingKeyHeaders();

    const runId = await seedRunRow(scope, { userId: member.user.id });
    const soon = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);

    const makeExpiringDoc = async () => {
      const up = await stageUpload(
        scope,
        member.user.id,
        "k.txt",
        new TextEncoder().encode("keepme"),
      );
      const doc = await createFileFromUpload(scope, memberActor, up, { runId });
      await db.update(files).set({ expiresAt: soon }).where(eq(files.id, doc.id));
      return doc;
    };

    // Stranger (member, not creator, may not read the run) → 404.
    const doc1 = await makeExpiringDoc();
    const hidden = await app.request(`/api/files/${doc1.id}/keep`, {
      method: "POST",
      headers: strangerHeaders,
    });
    expect(hidden.status).toBe(404);

    // Reads the run, holds no grant → 403, expiry untouched.
    const forbid = await app.request(`/api/files/${doc1.id}/keep`, {
      method: "POST",
      headers: supervisorHeaders,
    });
    expect(forbid.status).toBe(403);
    const [stillExpiring] = await db.select().from(files).where(eq(files.id, doc1.id));
    expect(stillExpiring!.expiresAt).not.toBeNull();

    // Creator (member) → 200, expiresAt cleared in the DB + on the wire.
    const byCreator = await app.request(`/api/files/${doc1.id}/keep`, {
      method: "POST",
      headers: memberHeaders,
    });
    expect(byCreator.status).toBe(200);
    expect(((await byCreator.json()) as { expiresAt: string | null }).expiresAt).toBeNull();
    const [kept] = await db.select().from(files).where(eq(files.id, doc1.id));
    expect(kept!.expiresAt).toBeNull();
    // Idempotent: keeping an already-permanent file is a no-op 200.
    const again = await app.request(`/api/files/${doc1.id}/keep`, {
      method: "POST",
      headers: memberHeaders,
    });
    expect(again.status).toBe(200);
    // The keep wrote an audit event for the change.
    const audit = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "file.kept"), eq(auditEvents.resourceId, doc1.id)));
    expect(audit).toHaveLength(1);

    // Admin/owner (ctx.user) keeps a member's file via files:delete.
    const doc2 = await makeExpiringDoc();
    const byAdmin = await app.request(`/api/files/${doc2.id}/keep`, {
      method: "POST",
      headers: authHeaders(ctx),
    });
    expect(byAdmin.status).toBe(200);
    const [keptByAdmin] = await db.select().from(files).where(eq(files.id, doc2.id));
    expect(keptByAdmin!.expiresAt).toBeNull();

    // Unknown id → 404.
    const missing = await app.request(`/api/files/file_missing123/keep`, {
      method: "POST",
      headers: authHeaders(ctx),
    });
    expect(missing.status).toBe(404);
  });

  it("GC deletes only expired unlinked files and decrements the quota", async () => {
    const runId = await seedRunRow(scope);
    const upExpired = await stageUpload(scope, ctx.user.id, "e.txt", new TextEncoder().encode("e"));
    const upKeep = await stageUpload(scope, ctx.user.id, "k.txt", new TextEncoder().encode("keep"));
    const expired = await createFileFromUpload(scope, userActor, upExpired, { runId });
    const permanent = await createFileFromUpload(scope, userActor, upKeep, { runId });
    const consumerRun = await seedRunRow(scope);
    await db
      .insert(fileLinks)
      .values({ fileId: expired.id, consumerRunId: consumerRun, orgId: ctx.orgId });

    // Force the first file past its retention deadline.
    await db
      .update(files)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(files.id, expired.id));

    const removed = await cleanupExpiredFiles();
    expect(removed).toBe(0);

    const [linkedRow] = await db.select().from(files).where(eq(files.id, expired.id));
    expect(linkedRow).toBeDefined();
    const [keepRow] = await db.select().from(files).where(eq(files.id, permanent.id));
    expect(keepRow).toBeDefined();

    // Once the consumer disappears, its FK-cascaded link no longer protects
    // the expired file and the next sweep removes it.
    await db.delete(runs).where(eq(runs.id, consumerRun));
    expect(await cleanupExpiredFiles()).toBe(1);
    const [goneRow] = await db.select().from(files).where(eq(files.id, expired.id));
    expect(goneRow).toBeUndefined();
    expect(await orgBytesUsed(ctx.orgId)).toBe(permanent.size);
  });

  it("deleting a run cascades its files rows", async () => {
    const runId = await seedRunRow(scope);
    const up = await stageUpload(scope, ctx.user.id, "c.txt", new TextEncoder().encode("cascade"));
    const doc = await createFileFromUpload(scope, userActor, up, { runId });

    await db.delete(runs).where(eq(runs.id, runId));

    const [row] = await db.select().from(files).where(eq(files.id, doc.id));
    expect(row).toBeUndefined();
  });

  it("rejects an over-quota materialization synchronously (403) — no row, no counter change", async () => {
    await withEnv("ORG_STORAGE_QUOTA_BYTES", "8", async () => {
      const runId = await seedRunRow(scope);
      const up = await stageUpload(
        scope,
        ctx.user.id,
        "big.txt",
        new TextEncoder().encode("way too many bytes"),
      );
      await expect(createFileFromUpload(scope, userActor, up, { runId })).rejects.toMatchObject({
        status: 403,
        code: "storage_limit_exceeded",
      });
      // No row materialized and the org counter is untouched.
      const rows = await db.select().from(files).where(eq(files.runId, runId));
      expect(rows).toHaveLength(0);
      expect(await orgBytesUsed(ctx.orgId)).toBe(0);
    });
  });

  it("rejects an over-cap file synchronously (413)", async () => {
    await withEnv("FILE_MAX_BYTES", "4", async () => {
      const runId = await seedRunRow(scope);
      const up = await stageUpload(
        scope,
        ctx.user.id,
        "big.txt",
        new TextEncoder().encode("more than four"),
      );
      await expect(createFileFromUpload(scope, userActor, up, { runId })).rejects.toMatchObject({
        status: 413,
      });
      const rows = await db.select().from(files).where(eq(files.runId, runId));
      expect(rows).toHaveLength(0);
    });
  });

  it("materialization I/O failure rolls back the partial batch", async () => {
    const runId = await seedRunRow(scope);
    // First upload materializes cleanly; the second id points at nothing → the
    // whole batch must unwind (first doc deleted).
    const goodUpload = await stageUpload(
      scope,
      ctx.user.id,
      "ok.txt",
      new TextEncoder().encode("ok"),
    );
    await expect(
      materializeRunUploads(scope, userActor, runId, "@scope/agent", [
        { uploadId: goodUpload, fileId: `file_${crypto.randomUUID()}`, sha256: "" },
        { uploadId: "upl_does_not_exist", fileId: `file_${crypto.randomUUID()}`, sha256: "" },
      ]),
    ).rejects.toMatchObject({ status: 404 });

    // No half-state: zero file rows for the run, org counter back to 0.
    const rows = await db.select().from(files).where(eq(files.runId, runId));
    expect(rows).toHaveLength(0);
    expect(await orgBytesUsed(ctx.orgId)).toBe(0);
  });

  it("a launch whose files cannot be materialized ends its run failed, once, without a loop", async () => {
    await seedDefaultOrgModel(ctx);
    const packageId = "@docsorg/reader";
    const manifest = {
      ...inlineAgentManifest(),
      name: packageId,
      dependencies: {},
      integrations_configuration: {},
    } as unknown as AgentManifest;
    await seedPackage({ id: packageId, orgId: ctx.orgId, draftManifest: manifest });
    const statuses: string[] = [];
    resetModules();
    await loadModulesFromInstances(
      [
        {
          manifest: { id: "status-spy", name: "Status Spy", version: "0.0.0" },
          async init() {},
          events: { onRunStatusChange: ({ status }) => void statuses.push(status) },
        },
      ],
      { databaseUrl: null, redisUrl: null, appUrl: "http://localhost" } as never,
    );
    const goodUpload = await stageUpload(
      scope,
      ctx.user.id,
      "ok.txt",
      new TextEncoder().encode("ok"),
    );
    const runId = `run_${crypto.randomUUID()}`;
    try {
      await expect(
        prepareAndExecuteRun({
          runId,
          agent: { id: packageId, manifest, prompt: "Lis le fichier.", source: "local" },
          ...scope,
          actor: userActor,
          payerUserId: null,
          pendingFiles: [
            { uploadId: goodUpload, fileId: `file_${crypto.randomUUID()}`, sha256: "" },
            { uploadId: "upl_does_not_exist", fileId: `file_${crypto.randomUUID()}`, sha256: "" },
          ],
        }),
      ).rejects.toMatchObject({ status: 404 });
    } finally {
      await restoreDiscoveredModules();
    }

    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.status).toBe("failed");
    expect(run!.error).toBe("Failed to persist input files");
    expect(run!.sinkClosedAt).not.toBeNull();
    expect(statuses).toEqual(["failed"]);
    expect(await runTranscript(runId)).toEqual([]);
    expect(await db.select().from(files).where(eq(files.runId, runId))).toHaveLength(0);
  });

  it("list visibility: run docs follow run visibility, chat docs stay private, end-users see only own", async () => {
    // Member A + member B in the org.
    const memberA = await createTestUser({ email: "a@list.test" });
    await addOrgMember(ctx.orgId, memberA.id, "member");
    const actorA: Actor = { type: "user", id: memberA.id };
    const memberB = await createTestUser({ email: "b@list.test" });
    await addOrgMember(ctx.orgId, memberB.id, "member");
    const actorB: Actor = { type: "user", id: memberB.id };

    // Member B's RUN-contained file.
    const runB = await seedRunRow(scope, { userId: memberB.id });
    const upRun = await stageUpload(
      scope,
      memberB.id,
      "runb.txt",
      new TextEncoder().encode("runb"),
    );
    const runDoc = await createFileFromUpload(scope, actorB, upRun, { runId: runB });

    // Member B's CHAT-contained file (private to B's session).
    const sessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({
      id: sessionId,
      orgId: ctx.orgId,
      userId: memberB.id,
    });
    const upChat = await stageUpload(
      scope,
      memberB.id,
      "chat.txt",
      new TextEncoder().encode("chat"),
    );
    const chatDoc = await createFileFromUpload(scope, actorB, upChat, {
      chatSessionId: sessionId,
    });

    // Member A sees neither: the run doc inherits B's run, which A may not
    // read without `runs:read-all`, and the chat doc is B's session.
    const asA = await listFilesIn(scope, actorA, {}, NO_GRANTS);
    const idsA = asA.data.map((d) => d.id);
    expect(idsA).not.toContain(runDoc.id);
    expect(idsA).not.toContain(chatDoc.id);

    // A holding `runs:read-all` reads B's run doc — and STILL not B's chat
    // doc: a conversation is private whatever the run grant says.
    const asASupervising = await listFilesIn(scope, actorA, {}, READS_EVERY_RUN);
    const idsASupervising = asASupervising.data.map((d) => d.id);
    expect(idsASupervising).toContain(runDoc.id);
    expect(idsASupervising).not.toContain(chatDoc.id);

    // Member B sees both (owns the run and the chat session).
    const asB = await listFilesIn(scope, actorB, {}, NO_GRANTS);
    const idsB = asB.data.map((d) => d.id);
    expect(idsB).toContain(runDoc.id);
    expect(idsB).toContain(chatDoc.id);

    // An end-user sees neither (isolation unchanged).
    const eu = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
    const asEu = await listFilesIn(scope, { type: "end_user", id: eu.id }, {}, NO_GRANTS);
    expect(asEu.data).toHaveLength(0);
  });

  it("FOR UPDATE re-check: two concurrent run outputs — only the one that fits commits, loser 413", async () => {
    // RUN_MAX_OUTPUT_BYTES = 15 so two 10-byte publishes cannot both land. Both
    // stream their bytes fully (the per-run cap is no longer checked mid-stream);
    // the org `FOR UPDATE` lock serialises the commit-time re-check, so the second
    // observes the first's committed total (10) and is rejected (10 + 10 > 15).
    await withEnv("RUN_MAX_OUTPUT_BYTES", "15", async () => {
      const runId = await seedRunRow(scope);
      const results = await Promise.allSettled([
        publishStream(scope, runId, "a.txt", "0123456789"),
        publishStream(scope, runId, "b.txt", "abcdefghij"),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ status: 413 });

      // Exactly one row committed, and the org counter reflects only its 10 bytes.
      const rows = await db.select().from(files).where(eq(files.runId, runId));
      expect(rows).toHaveLength(1);
      expect(await orgBytesUsed(ctx.orgId)).toBe(10);
    });
  });

  it("re-POST of an already-committed file dedups (200) even when the run budget is exhausted", async () => {
    // Regression: the per-run cap is enforced at commit time only, NOT mid-stream.
    // A lost-response retry (or sweep rerun) re-publishes an already-committed
    // file when the run's output total already sits at/over the cap. The retry
    // must be an idempotent dedup, not a 413 — the mid-stream run-cap check used
    // to trip first and defeat that idempotency.
    await withEnv("RUN_MAX_OUTPUT_BYTES", "10", async () => {
      const runId = await seedRunRow(scope);
      // First publish lands and consumes the entire run budget (10 of 10 bytes).
      const first = await publishStream(scope, runId, "out.txt", "0123456789");
      expect(first.deduped).toBe(false);

      // Same (run, sha256, name) re-POST with the budget fully spent → dedup, not 413.
      const retry = await publishStream(scope, runId, "out.txt", "0123456789");
      expect(retry.deduped).toBe(true);
      expect(retry.row.id).toBe(first.row.id);

      // Exactly one row, counted once — the retry stored no second copy.
      const rows = await db.select().from(files).where(eq(files.runId, runId));
      expect(rows).toHaveLength(1);
      expect(await orgBytesUsed(ctx.orgId)).toBe(10);
    });
  });

  it("concurrent identical (sha256, name) run publishes never double-insert or double-count", async () => {
    // Same content + same name from two racing publishes. The partial unique
    // index `(run_id, sha256, name) WHERE purpose = 'agent_output'` guarantees a
    // single row and a single byte-count no matter which caller wins.
    //
    // Which path the loser takes is timing-dependent: the fast-path SELECT may
    // already see the winner (→ dedup 200), OR both may miss it and race on the
    // insert (→ 23505). BOTH are now recovered: `isUniqueViolation`
    // (files.ts) walks the `cause` chain, so Drizzle's `DrizzleQueryError`
    // wrapper no longer hides the PG code and the loser re-reads the winner's
    // row instead of rethrowing. The dedup contract is therefore asserted
    // UNCONDITIONALLY — a regression that reintroduces the rethrow fails here
    // rather than silently skipping the assertions.
    const runId = await seedRunRow(scope);
    const [r1, r2] = await Promise.all([
      publishStream(scope, runId, "same.txt", "identical-bytes"),
      publishStream(scope, runId, "same.txt", "identical-bytes"),
    ]);

    // The DB unique index makes double-insert / double-count impossible.
    const rows = await db.select().from(files).where(eq(files.runId, runId));
    expect(rows).toHaveLength(1);
    expect(await orgBytesUsed(ctx.orgId)).toBe("identical-bytes".length);

    // Both publishes resolve to the SAME row: exactly one fresh insert, exactly
    // one dedup — whichever of the two paths the loser actually took.
    expect(r1.row.id).toBe(r2.row.id);
    expect(r1.row.id).toBe(rows[0]!.id);
    expect([r1.deduped, r2.deduped].filter(Boolean)).toHaveLength(1);
  });

  it("dedups an identical concurrent publish before exact run caps reject it", async () => {
    const runId = await seedRunRow(scope);
    const content = "fills-cap";

    await withEnv("RUN_MAX_OUTPUT_BYTES", String(content.length), async () => {
      await withEnv("RUN_MAX_FILES", "1", async () => {
        // Hold the same serialization lock commits use until BOTH request
        // objects have landed. This deterministically makes both optimistic
        // dedup SELECTs miss before either caller can insert.
        let releaseOrgLock!: () => void;
        let markOrgLocked!: () => void;
        const orgLocked = new Promise<void>((resolve) => {
          markOrgLocked = resolve;
        });
        const release = new Promise<void>((resolve) => {
          releaseOrgLock = resolve;
        });
        const blocker = db.transaction(async (tx) => {
          await tx
            .select({ id: organizations.id })
            .from(organizations)
            .where(eq(organizations.id, scope.orgId))
            .for("update")
            .limit(1);
          markOrgLocked();
          await release;
        });
        await orgLocked;

        const pending = Promise.all([
          publishStream(scope, runId, "same.html", content),
          publishStream(scope, runId, "same.html", content, undefined, "text/html"),
        ]);

        // Each publish writes its unique temporary object before trying to take
        // the org lock. Wait until both are present, then give their dedup reads
        // one turn to settle behind the blocker.
        let objectCount = 0;
        const deadline = Date.now() + 2_000;
        while (Date.now() < deadline) {
          objectCount = (await fileObjectKeys(`${scope.spaceId}/`)).length;
          if (objectCount >= 2) break;
          await Bun.sleep(10);
        }
        expect(objectCount).toBeGreaterThanOrEqual(2);
        await Bun.sleep(10);
        releaseOrgLock();
        await blocker;

        const [first, second] = await pending;
        expect([first.deduped, second.deduped].filter(Boolean)).toHaveLength(1);
        expect(first.row.id).toBe(second.row.id);

        const rows = await db.select().from(files).where(eq(files.runId, runId));
        expect(rows).toHaveLength(1);
        expect(await orgBytesUsed(ctx.orgId)).toBe(content.length);
      });
    });
  });

  it("GET /content: 403 for a member who is not the upload's creator, 200 for an agent_output", async () => {
    // Member A uploads on a run; member B (a second org member) can read the
    // metadata via the container ACL but the bytes are creator-only (D2/S1).
    const memberA = await memberContext(ctx, "member");
    const actorA: Actor = { type: "user", id: memberA.user.id };
    // B reads A's run through the `builder` preset's `runs:read-all` — without
    // it the file would be a 404 and the per-file layer never reached.
    const bHeaders = authHeaders(await memberContext(ctx, "member", "builder"));

    const runId = await seedRunRow(scope, { userId: memberA.user.id });
    const up = await stageUpload(
      scope,
      memberA.user.id,
      "priv.txt",
      new TextEncoder().encode("A private"),
    );
    const upload = await createFileFromUpload(scope, actorA, up, { runId });

    const meta = await app.request(`/api/files/${upload.id}`, { headers: bHeaders });
    expect(meta.status).toBe(200);
    const dto = (await meta.json()) as { capabilities: { download: boolean } };
    expect(dto.capabilities.download).toBe(false);

    const content = await app.request(`/api/files/${upload.id}/content`, { headers: bHeaders });
    expect(content.status).toBe(403);

    // An agent_output on the same run is downloadable by any container reader.
    const { row: output } = await publishStream(scope, runId, "report.txt", "agent deliverable");
    const outContent = await app.request(`/api/files/${output.id}/content`, {
      headers: bHeaders,
    });
    expect(outContent.status).toBe(200);
  });

  it("capability matrix: creator / other member / manage-permission / agent_output", async () => {
    const creator = await createTestUser({ email: "creator@caps.test" });
    await addOrgMember(ctx.orgId, creator.id, "member");
    const creatorActor: Actor = { type: "user", id: creator.id };
    const other = await createTestUser({ email: "other@caps.test" });
    await addOrgMember(ctx.orgId, other.id, "member");
    const otherActor: Actor = { type: "user", id: other.id };

    const runId = await seedRunRow(scope, { userId: creator.id });
    const up = await stageUpload(scope, creator.id, "u.txt", new TextEncoder().encode("upload"));
    const upload = await createFileFromUpload(scope, creatorActor, up, { runId });
    const { row: output } = await publishStream(scope, runId, "o.txt", "output");

    // Creator of the user_upload → full metadata + download + lifecycle (on an
    // unbounded credential: a cookie session, whose ceiling admits everything).
    expect(
      (
        await resolveInSpace(scope, creatorActor, upload.id, NO_GRANTS, {
          creatorCanManage: true,
        })
      )?.capabilities,
    ).toMatchObject({
      metadata: true,
      download: true,
      keep: true,
      delete: true,
    });
    // Other member without `runs:read-all` → the creator's run is not theirs to
    // read, so the file is not theirs to resolve.
    expect(await resolveInSpace(scope, otherActor, upload.id, NO_GRANTS)).toBeNull();
    // Other member reading the run, not the creator, no grant → resolved but OPAQUE.
    expect(
      (await resolveInSpace(scope, otherActor, upload.id, READS_EVERY_RUN))?.capabilities,
    ).toMatchObject({
      metadata: false,
      download: false,
      preview: false,
      keep: false,
      delete: false,
    });
    // Other member WITH files:delete → may keep/delete; metadata stays opaque.
    expect(
      (
        await resolveInSpace(
          scope,
          otherActor,
          upload.id,
          new Set([...READS_EVERY_RUN, "files:delete"]),
        )
      )?.capabilities,
    ).toMatchObject({ metadata: false, download: false, keep: true, delete: true });
    // agent_output → any member reading the run gets full metadata + download.
    expect(
      (await resolveInSpace(scope, otherActor, output.id, READS_EVERY_RUN))?.capabilities,
    ).toMatchObject({
      metadata: true,
      download: true,
    });
  });

  it("rejects storage objects whose actual size differs from the recorded file", async () => {
    const run = await seedRunRow(scope, { userId: ctx.user.id });
    const { row } = await publishStream(scope, run, "note.txt", "hello");
    expect(await readStoredFileBytes(row)).toEqual(new TextEncoder().encode("hello"));
    expect(await readStoredFileBytes({ ...row, size: row.size + 1 })).toBeNull();
    await expect(readStoredFileBytes({ ...row, size: row.size - 1 })).rejects.toThrow(
      "exceeds its recorded size",
    );
  });

  it("a chat attachment resolves as wide as the caller reads runs", async () => {
    // The gallery a chat user picks an `appfile://` from is filtered by
    // `runs:read-all`. The attach has to answer that same set, or an admin
    // attaching the file the picker just offered gets a 404.
    const colleague = await createTestUser({ email: "colleague@attach.test" });
    await addOrgMember(ctx.orgId, colleague.id, "member");
    const theirRun = await seedRunRow(scope, { userId: colleague.id });
    const { row: theirOutput } = await publishStream(scope, theirRun, "leur.txt", "leur livrable");

    const ownRun = await seedRunRow(scope, { userId: ctx.user.id });
    const { row: ownOutput } = await publishStream(scope, ownRun, "mien.txt", "mon livrable");

    const chatSessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({
      id: chatSessionId,
      orgId: ctx.orgId,
      userId: ctx.user.id,
    });
    const attach = (fileId: string, permissions: ReadonlySet<string>) =>
      resolveChatAttachment({
        orgId: ctx.orgId,
        userId: ctx.user.id,
        chatSessionId,
        uri: `appfile://${fileId}`,
        // `files:read` is what lets a caller attach a stored file at all; the set under test widens it.
        spaces: [{ id: ctx.defaultSpaceId, permissions: new Set([...permissions, "files:read"]) }],
        personalSpaceId: null,
        beforeResolve: async () => {},
      });

    // The colleague's run output: readable with the grant, indistinguishable
    // from a missing file without it.
    expect((await attach(theirOutput.id, READS_EVERY_RUN)).uri).toBe(`appfile://${theirOutput.id}`);
    await expect(attach(theirOutput.id, NO_GRANTS)).rejects.toMatchObject({ status: 404 });

    // The session owner's own run output is theirs either way — the grant
    // widens the set, it never gates ownership.
    expect((await attach(ownOutput.id, NO_GRANTS)).uri).toBe(`appfile://${ownOutput.id}`);
    expect((await attach(ownOutput.id, READS_EVERY_RUN)).uri).toBe(`appfile://${ownOutput.id}`);

    // Without `files:read` even the owner's own file is as absent as a missing one.
    await expect(
      resolveChatAttachment({
        orgId: ctx.orgId,
        userId: ctx.user.id,
        chatSessionId,
        uri: `appfile://${ownOutput.id}`,
        spaces: [{ id: ctx.defaultSpaceId, permissions: READS_EVERY_RUN }],
        personalSpaceId: null,
        beforeResolve: async () => {},
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("a conversation resolves the files of its runs across the listed spaces", async () => {
    const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
    const otherScope = { orgId: ctx.orgId, spaceId: other.id };
    // A conversation has no owning space: it belongs to its author alone.
    const sessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({
      id: sessionId,
      orgId: ctx.orgId,
      userId: ctx.user.id,
    });
    const inDefault = await seedRunRow(scope, { chatSessionId: sessionId });
    const { row: first } = await publishStream(scope, inDefault, "first.txt", "first");
    const inOther = await seedRunRow(otherScope, { chatSessionId: sessionId });
    const { row: second } = await publishStream(otherScope, inOther, "second.txt", "second");
    // A run of the same space that belongs to no conversation is not context.
    const unrelated = await seedRunRow(otherScope);
    await publishStream(otherScope, unrelated, "unrelated.txt", "unrelated");
    // A file of a listed space produced by the session's run in the other space: the space
    // filter keeps it, only the run's own space decides.
    const { row: crossed } = await publishStream(scope, inOther, "crossed.txt", "crossed");

    const grants = [
      { spaceId: ctx.defaultSpaceId, permissions: READS_EVERY_RUN },
      { spaceId: other.id, permissions: READS_EVERY_RUN },
    ];
    const ids = async (listed: typeof grants) =>
      new Set(
        (
          await listFilesForActor(
            ctx.orgId,
            listed,
            userActor,
            { contextChatSessionId: sessionId },
            { fileAccess: { grants: listed } },
          )
        ).data.map((file) => file.id),
      );
    expect(await ids(grants)).toEqual(new Set([first.id, second.id, crossed.id]));
    // The session's runs are read in the listed spaces only: `crossed` sits in the listed space,
    // its run does not.
    expect(await ids(grants.slice(0, 1))).toEqual(new Set([first.id]));

    // Someone else's conversation resolves nothing.
    const stranger = await createTestUser({ email: "chat-session-stranger@docs.test" });
    await addOrgMember(ctx.orgId, stranger.id, "member");
    expect(
      (
        await listFilesForActor(
          ctx.orgId,
          grants,
          { type: "user", id: stranger.id },
          { contextChatSessionId: sessionId },
          { fileAccess: { grants } },
        )
      ).data,
    ).toEqual([]);
  });

  it("resolves several files in one pass, each in its own space", async () => {
    const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
    const otherScope = { orgId: ctx.orgId, spaceId: other.id };
    const ids: string[] = [];
    for (const target of [scope, scope, otherScope, otherScope]) {
      const runId = await seedRunRow(target, { userId: ctx.user.id });
      ids.push(
        (await publishStream(target, runId, "f.txt", "x", { userId: ctx.user.id, endUserId: null }))
          .row.id,
      );
    }
    const resolved = await resolveFilesAcrossSpaces(
      ctx.orgId,
      userActor,
      [...ids, ids[0]!, "file_missing00", "not-an-id"],
      {
        grants: [
          { spaceId: ctx.defaultSpaceId, permissions: new Set(["files:read"]) },
          { spaceId: other.id, permissions: new Set<string>() },
        ],
      },
    );
    // The default space's two files, once each; the other space holds no `files:read`.
    expect(resolved.map((file) => file.row.id).sort()).toEqual([ids[0]!, ids[1]!].sort());
  });

  it("a chat attachment resolves in the space its file belongs to, under the caller's set there", async () => {
    const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
    const otherScope = { orgId: ctx.orgId, spaceId: other.id };
    const colleague = await createTestUser({ email: "colleague@orgattach.test" });
    await addOrgMember(ctx.orgId, colleague.id, "member");
    const theirRun = await seedRunRow(otherScope, { userId: colleague.id });
    const { row: output } = await publishStream(otherScope, theirRun, "leur.txt", "leur livrable");

    const chatSessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({
      id: chatSessionId,
      orgId: ctx.orgId,
      userId: ctx.user.id,
    });
    const attach = (uri: string, spaces: Array<{ id: string; permissions: ReadonlySet<string> }>) =>
      resolveChatAttachment({
        orgId: ctx.orgId,
        userId: ctx.user.id,
        chatSessionId,
        uri,
        spaces,
        personalSpaceId: null,
        beforeResolve: async () => {},
      });
    const here = { id: ctx.defaultSpaceId, permissions: READS_EVERY_RUN };

    // Resolved in the other space, under its set: readable with the grant there, not without.
    const resolved = await attach(`appfile://${output.id}`, [
      here,
      { id: other.id, permissions: new Set(["files:read", ...READS_EVERY_RUN]) },
    ]);
    expect(resolved).toMatchObject({ uri: `appfile://${output.id}`, spaceId: other.id });
    await expect(
      attach(`appfile://${output.id}`, [here, { id: other.id, permissions: NO_GRANTS }]),
    ).rejects.toMatchObject({ status: 404 });
    // A space the caller may not attach in is as absent as a missing file.
    await expect(attach(`appfile://${output.id}`, [here])).rejects.toMatchObject({ status: 404 });
  });

  it("a chat upload materializes in the caller's personal space and touches no space", async () => {
    const personal = await seedSpace({
      orgId: ctx.orgId,
      name: "Mon espace",
      ownerUserId: ctx.user.id,
      visibility: "private",
    });
    const personalScope = { orgId: ctx.orgId, spaceId: personal.id };
    const chatSessionId = `chs_${crypto.randomUUID()}`;
    await db
      .insert(chatSessions)
      .values({ id: chatSessionId, orgId: ctx.orgId, userId: ctx.user.id });
    const filesOfSession = () =>
      db
        .select({ spaceId: files.spaceId })
        .from(files)
        .where(eq(files.chatSessionId, chatSessionId));
    const announced: string[] = [];
    // A limited conversation: the turn acts in the team space alone, the personal space is
    // neither one of its spaces nor touched.
    const teamGrant = { id: ctx.defaultSpaceId, permissions: new Set(["files:read"]) };
    const attach = (uri: string, personalSpaceId: string | null = personal.id) =>
      resolveChatAttachment({
        orgId: ctx.orgId,
        userId: ctx.user.id,
        chatSessionId,
        uri,
        spaces: [teamGrant],
        personalSpaceId,
        beforeResolve: async (spaceId) => {
          announced.push(spaceId);
        },
      });

    // Staged in a team space, even one the turn acts in: refused, and nothing materialized.
    const inTeam = await stageUpload(
      scope,
      ctx.user.id,
      "equipe.txt",
      new TextEncoder().encode("x"),
    );
    await expect(attach(`upload://${inTeam}`)).rejects.toMatchObject({ status: 404 });
    expect(await filesOfSession()).toEqual([]);

    // Staged in the personal space: materialized there, held by the conversation.
    const upload = await stageUpload(
      personalScope,
      ctx.user.id,
      "perso.txt",
      new TextEncoder().encode("contenu"),
    );
    // Under a role preview the turn reaches no personal space: an upload staged there before
    // the preview is refused, and nothing materializes.
    await expect(attach(`upload://${upload}`, null)).rejects.toMatchObject({
      status: 404,
    });
    expect(await filesOfSession()).toEqual([]);
    const materialized = await attach(`upload://${upload}`);
    expect(materialized.spaceId).toBe(personal.id);
    expect(await filesOfSession()).toEqual([{ spaceId: personal.id }]);
    expect(announced).toEqual([]);

    // Re-attaching the conversation's own file resolves through the conversation, outside the
    // turn's spaces, and still touches none.
    expect(await attach(materialized.uri)).toMatchObject({ spaceId: personal.id });
    expect(announced).toEqual([]);

    // Another member's personal space is not the caller's: their upload is a 404 here.
    const colleague = await createTestUser({ email: "colleague@personal-upload.test" });
    await addOrgMember(ctx.orgId, colleague.id, "member");
    const theirs = await seedSpace({
      orgId: ctx.orgId,
      name: "Leur espace",
      ownerUserId: colleague.id,
      visibility: "private",
    });
    const foreign = await stageUpload(
      { orgId: ctx.orgId, spaceId: theirs.id },
      ctx.user.id,
      "ailleurs.txt",
      new TextEncoder().encode("x"),
    );
    await expect(attach(`upload://${foreign}`)).rejects.toMatchObject({ status: 404 });
  });

  it("an unlimited conversation's own upload touches no space, though the turn acts in its space", async () => {
    const personal = await seedSpace({
      orgId: ctx.orgId,
      name: "Mon espace",
      ownerUserId: ctx.user.id,
      visibility: "private",
    });
    const personalScope = { orgId: ctx.orgId, spaceId: personal.id };
    const chatSessionId = `chs_${crypto.randomUUID()}`;
    await db
      .insert(chatSessions)
      .values({ id: chatSessionId, orgId: ctx.orgId, userId: ctx.user.id });
    const png = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      ),
      (char) => char.charCodeAt(0),
    );
    const announced: string[] = [];
    const grants = [{ id: personal.id, permissions: new Set(["files:read"]) }];
    const request = {
      orgId: ctx.orgId,
      userId: ctx.user.id,
      chatSessionId,
      // The personal space is one of the turn's: an unlimited conversation acts there.
      spaces: grants,
      personalSpaceId: personal.id,
      beforeResolve: async (spaceId: string) => {
        announced.push(spaceId);
      },
    };
    const upload = await stageUpload(personalScope, ctx.user.id, "p.png", png, "image/png");
    const attached = await resolveChatAttachment({ ...request, uri: `upload://${upload}` });
    expect(await resolveChatAttachment({ ...request, uri: attached.uri })).toMatchObject({
      spaceId: personal.id,
    });
    expect(
      (await readChatAttachment({ ...request, uri: attached.uri, kind: "image", maxBytes: 1024 }))
        ?.bytes,
    ).toEqual(png);
    expect(announced).toEqual([]);

    // A file of that space the conversation does not hold still touches it.
    const { row: output } = await publishStream(
      personalScope,
      await seedRunRow(personalScope, { userId: ctx.user.id }),
      "out.txt",
      "x",
    );
    await resolveChatAttachment({ ...request, uri: `appfile://${output.id}` });
    expect(announced).toEqual([personal.id]);
  });

  it("a conversation's own file in a team space touches that space", async () => {
    const personal = await seedSpace({
      orgId: ctx.orgId,
      name: "Mon espace",
      ownerUserId: ctx.user.id,
      visibility: "private",
    });
    const chatSessionId = `chs_${crypto.randomUUID()}`;
    await db
      .insert(chatSessions)
      .values({ id: chatSessionId, orgId: ctx.orgId, userId: ctx.user.id });
    // A file the conversation holds in the team space, as an upload staged there.
    const png = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      ),
      (char) => char.charCodeAt(0),
    );
    const upload = await stageUpload(scope, ctx.user.id, "t.png", png, "image/png");
    const file = await createFileFromUpload(scope, userActor, upload, { chatSessionId });
    const announced: string[] = [];
    const request = {
      orgId: ctx.orgId,
      userId: ctx.user.id,
      chatSessionId,
      uri: `appfile://${file.id}`,
      spaces: [{ id: ctx.defaultSpaceId, permissions: new Set(["files:read"]) }],
      personalSpaceId: personal.id,
      beforeResolve: async (spaceId: string) => {
        announced.push(spaceId);
      },
    };
    await resolveChatAttachment(request);
    expect(announced).toEqual([ctx.defaultSpaceId]);
    expect(
      (await readChatAttachment({ ...request, kind: "image", maxBytes: 1024 }))?.bytes,
    ).toEqual(png);
    expect(announced).toEqual([ctx.defaultSpaceId, ctx.defaultSpaceId]);
  });

  it("a conversation reads its own attachment outside the turn's spaces; nobody else does", async () => {
    const personal = await seedSpace({
      orgId: ctx.orgId,
      name: "Mon espace",
      ownerUserId: ctx.user.id,
      visibility: "private",
    });
    const personalScope = { orgId: ctx.orgId, spaceId: personal.id };
    const chatSessionId = `chs_${crypto.randomUUID()}`;
    const otherSessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values([
      { id: chatSessionId, orgId: ctx.orgId, userId: ctx.user.id },
      { id: otherSessionId, orgId: ctx.orgId, userId: ctx.user.id },
    ]);
    const png = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      ),
      (char) => char.charCodeAt(0),
    );
    const upload = await stageUpload(personalScope, ctx.user.id, "photo.png", png, "image/png");
    const file = await createFileFromUpload(personalScope, userActor, upload, { chatSessionId });

    const read = (
      userId: string,
      sessionId: string,
      personalSpaceId: string | null = personal.id,
    ) =>
      readChatAttachment({
        orgId: ctx.orgId,
        userId,
        chatSessionId: sessionId,
        uri: `appfile://${file.id}`,
        // A later turn of a limited conversation: the team space alone.
        spaces: [{ id: ctx.defaultSpaceId, permissions: new Set(["files:read"]) }],
        personalSpaceId,
        beforeResolve: async () => {
          throw new Error("a conversation's own file touches no space");
        },
        kind: "image",
        maxBytes: 1024,
      });

    expect((await read(ctx.user.id, chatSessionId))?.bytes).toEqual(png);
    // Only while the turn reaches the caller's personal space (a role preview's does not).
    expect(await read(ctx.user.id, chatSessionId, null)).toBeNull();
    // Another conversation of the same user does not hold it, and its spaces do not include it.
    expect(await read(ctx.user.id, otherSessionId)).toBeNull();
    // Another member naming the conversation is refused by the container ACL.
    const stranger = await createTestUser({ email: "stranger@personal-read.test" });
    await addOrgMember(ctx.orgId, stranger.id, "member");
    expect(await read(stranger.id, chatSessionId)).toBeNull();
  });

  it("a chat attachment the caller cannot read announces no space", async () => {
    const colleague = await createTestUser({ email: "colleague@refused-attach.test" });
    await addOrgMember(ctx.orgId, colleague.id, "member");
    const theirRun = await seedRunRow(scope, { userId: colleague.id });
    const { row: theirOutput } = await publishStream(scope, theirRun, "leur.txt", "leur livrable");
    const chatSessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({
      id: chatSessionId,
      orgId: ctx.orgId,
      userId: ctx.user.id,
    });
    const announced: string[] = [];
    const attach = (permissions: ReadonlySet<string>) =>
      resolveChatAttachment({
        orgId: ctx.orgId,
        userId: ctx.user.id,
        chatSessionId,
        uri: `appfile://${theirOutput.id}`,
        spaces: [{ id: ctx.defaultSpaceId, permissions }],
        personalSpaceId: null,
        beforeResolve: async (spaceId) => {
          announced.push(spaceId);
        },
      });

    // Refused by the ACL: a 404, and the space is recorded nowhere.
    await expect(attach(NO_GRANTS)).rejects.toMatchObject({ status: 404 });
    expect(announced).toEqual([]);
    // Without `files:read`, the same refusal and nothing announced.
    await expect(attach(READS_EVERY_RUN)).rejects.toMatchObject({ status: 404 });
    expect(announced).toEqual([]);
    // Readable: announced once, then resolved.
    expect((await attach(new Set(["files:read", ...READS_EVERY_RUN]))).spaceId).toBe(
      ctx.defaultSpaceId,
    );
    expect(announced).toEqual([ctx.defaultSpaceId]);
  });

  it("a non-creator run reader gets a degraded DTO, a 403 on /content, and no preview token", async () => {
    const creator = await memberContext(ctx, "member");
    const creatorActor: Actor = { type: "user", id: creator.user.id };
    // The reader holds `runs:read-all` through `builder`; the run is the
    // creator's, so without it there would be nothing to degrade.
    const reader = await memberContext(ctx, "member", "builder");
    const readerHeaders = authHeaders(reader);

    const runId = await seedRunRow(scope, { userId: creator.user.id });
    const up = await stageUpload(
      scope,
      creator.user.id,
      "secret-notes.txt",
      new TextEncoder().encode("x"),
    );
    const upload = await createFileFromUpload(scope, creatorActor, up, { runId });

    // GET /:id → visible but opaque: generic name/mime, no sha256, no preview token.
    const meta = await app.request(`/api/files/${upload.id}`, { headers: readerHeaders });
    expect(meta.status).toBe(200);
    const dto = (await meta.json()) as {
      name: string;
      mime: string;
      sha256?: string;
      preview_url: string | null;
      capabilities: { metadata: boolean; download: boolean; preview: boolean };
    };
    expect(dto.name).toBe("file");
    expect(dto.mime).toBe("application/octet-stream");
    expect(dto.sha256).toBeUndefined();
    expect(dto.preview_url).toBeNull();
    expect(dto.capabilities).toMatchObject({ metadata: false, download: false, preview: false });

    // The chat may retain the same opaque reference, with no private filename or bytes.
    const request = {
      orgId: ctx.orgId,
      userId: reader.user.id,
      uri: `appfile://${upload.id}`,
      spaces: [
        { id: ctx.defaultSpaceId, permissions: new Set(["files:read", ...READS_EVERY_RUN]) },
      ],
      chatSessionId: "unused-existing-reference",
      personalSpaceId: null,
      beforeResolve: async () => {},
    };
    expect(await resolveChatAttachment(request)).toMatchObject({ name: dto.name, mime: dto.mime });
    expect(await readChatAttachment({ ...request, kind: "image", maxBytes: 1024 })).toBeNull();

    // /content is refused outright.
    const content = await app.request(`/api/files/${upload.id}/content`, {
      headers: readerHeaders,
    });
    expect(content.status).toBe(403);

    // The creator, by contrast, sees the real name + a minted preview token.
    const creatorHeaders = authHeaders(creator);
    const own = await app.request(`/api/files/${upload.id}`, { headers: creatorHeaders });
    const ownDto = (await own.json()) as { name: string; preview_url: string | null };
    expect(ownDto.name).toBe("secret-notes.txt");
    expect(ownDto.preview_url).toContain(`/preview/files/${upload.id}?t=`);
  });

  it("gates all three read routes on files:read — a narrowly scoped API key gets 403", async () => {
    const runId = await seedRunRow(scope);
    const { row: doc } = await publishStream(scope, runId, "gated.txt", "deliverable bytes");
    const paths = ["/api/files", `/api/files/${doc.id}`, `/api/files/${doc.id}/content`];

    // The narrowest key the platform can mint: `validateScopes` accepts an
    // empty scope list, so this key is a legitimate, fully authenticated
    // principal of the org — it just holds no grant. Before `files:read`
    // existed it could list and download every agent_output of the space.
    const unscoped = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: [],
    });
    const unscopedHeaders = {
      Authorization: `Bearer ${unscoped.rawKey}`,
      "X-Space-Id": ctx.defaultSpaceId,
    };
    for (const path of paths) {
      const res = await app.request(path, { headers: unscopedHeaders });
      expect(res.status).toBe(403);
      expect((await res.json()) as { code: string }).toMatchObject({ code: "forbidden" });
    }

    // A key carrying only `files:delete` is still refused on reads — the
    // grant is per action, not per family.
    const deleteOnly = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["files:delete"],
    });
    const deleteOnlyRes = await app.request(paths[1]!, {
      headers: {
        Authorization: `Bearer ${deleteOnly.rawKey}`,
        "X-Space-Id": ctx.defaultSpaceId,
      },
    });
    expect(deleteOnlyRes.status).toBe(403);

    // With the scope, the same principal reads normally.
    // `runs:read-all` alongside: the fixture's run has no actor, so without it
    // the gallery is correctly empty for this key and the case would stop
    // testing the `files:read` gate it is named for.
    const scoped = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["files:read", "runs:read-all"],
    });
    const scopedHeaders = {
      Authorization: `Bearer ${scoped.rawKey}`,
      "X-Space-Id": ctx.defaultSpaceId,
    };
    for (const path of paths) {
      const res = await app.request(path, { headers: scopedHeaders });
      expect(res.status).toBe(200);
    }
    const list = (await (await app.request(paths[0]!, { headers: scopedHeaders })).json()) as {
      data: { id: string }[];
    };
    expect(list.data.map((d) => d.id)).toEqual([doc.id]);
  });

  it("end-user (impersonated via API key) reads own docs, is blocked from others' and deletes none", async () => {
    const eu = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
    const euOther = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
    const euActor: Actor = { type: "end_user", id: eu.id };
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["files:read", "files:delete", "runs:read-all"],
    });
    const euHeaders = {
      Authorization: `Bearer ${key.rawKey}`,
      "X-Space-Id": ctx.defaultSpaceId,
      "Appstrate-User": eu.id,
    };

    const runId = await seedRunRow(scope, { endUserId: eu.id });
    const { row: output } = await publishStream(scope, runId, "eu-out.txt", "eu deliverable", {
      userId: null,
      endUserId: eu.id,
    });
    const up = await stageUpload(
      scope,
      { endUserId: eu.id },
      "eu-up.txt",
      new TextEncoder().encode("eu upload"),
    );
    const upload = await createFileFromUpload(scope, euActor, up, { runId });

    // Own run's agent_output → 200; own user_upload → 200.
    const ownOut = await app.request(`/api/files/${output.id}/content`, { headers: euHeaders });
    expect(ownOut.status).toBe(200);
    const ownUp = await app.request(`/api/files/${upload.id}/content`, { headers: euHeaders });
    expect(ownUp.status).toBe(200);

    // Another end-user's file is hidden entirely (container ACL → 404).
    const otherRun = await seedRunRow(scope, { endUserId: euOther.id });
    const { row: otherOut } = await publishStream(scope, otherRun, "other.txt", "not yours", {
      userId: null,
      endUserId: euOther.id,
    });
    const foreign = await app.request(`/api/files/${otherOut.id}`, { headers: euHeaders });
    expect(foreign.status).toBe(404);

    // An end-user cannot hold `files:delete`, so neither the grant nor the creator path is open
    // to a key acting for one, its own upload included.
    const asEndUser = await app.request(`/api/files/${upload.id}`, {
      method: "DELETE",
      headers: euHeaders,
    });
    expect(asEndUser.status).toBe(403);

    // The same key without the header manages the space's files.
    const { "Appstrate-User": _endUser, ...keyHeaders } = euHeaders;
    const del = await app.request(`/api/files/${upload.id}`, {
      method: "DELETE",
      headers: keyHeaders,
    });
    expect(del.status).toBe(204);
    const [gone] = await db.select().from(files).where(eq(files.id, upload.id));
    expect(gone).toBeUndefined();
  });

  it("Content-Disposition sanitizes header-injection and non-ASCII filenames", async () => {
    const runId = await seedRunRow(scope);

    // CRLF-injection attempt in the name: the ASCII fallback collapses control
    // chars to `_` and the RFC 5987 filename* percent-encodes them — no raw CRLF
    // ever reaches the header value.
    const { row: crlf } = await publishStream(scope, runId, "safe.txt", "crlf body");
    await db.update(files).set({ name: "a\r\nSet-Cookie: x.txt" }).where(eq(files.id, crlf.id));
    const res1 = await app.request(`/api/files/${crlf.id}/content`, {
      headers: authHeaders(ctx),
    });
    expect(res1.status).toBe(200);
    const cd1 = res1.headers.get("content-disposition")!;
    expect(cd1).not.toMatch(/[\r\n]/);
    expect(cd1).toContain('filename="a__Set-Cookie: x.txt"');
    expect(cd1).toContain("filename*=UTF-8''a%0D%0ASet-Cookie%3A%20x.txt");

    // Non-ASCII (accent + emoji): ASCII fallback underscores them, filename*
    // carries the UTF-8 percent-encoded real name.
    const { row: uni } = await publishStream(scope, runId, "safe2.txt", "unicode body");
    await db.update(files).set({ name: "héllo📄.txt" }).where(eq(files.id, uni.id));
    const res2 = await app.request(`/api/files/${uni.id}/content`, {
      headers: authHeaders(ctx),
    });
    const cd2 = res2.headers.get("content-disposition")!;
    expect(cd2).not.toMatch(/[\r\n]/);
    expect(cd2).toContain('filename="h_llo__.txt"');
    expect(cd2).toContain("filename*=UTF-8''h%C3%A9llo%F0%9F%93%84.txt");
  });

  it("DELETE unknown id → 404; list rejects a garbage purpose and clamps limit to the catch default", async () => {
    const runId = await seedRunRow(scope);
    const up = await stageUpload(scope, ctx.user.id, "x.txt", new TextEncoder().encode("x"));
    await createFileFromUpload(scope, userActor, up, { runId });

    const del = await app.request(`/api/files/file_missing`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(del.status).toBe(404);

    // Unknown purpose → 400 naming it, not a dropped filter widening the list.
    const garbage = await app.request(`/api/files?purpose=not_a_purpose`, {
      headers: authHeaders(ctx),
    });
    expect(garbage.status).toBe(400);
    expect(await garbage.json()).toMatchObject({ code: "invalid_request", param: "purpose" });

    // A limit above the maximum is refused; an in-range value is honored.
    const over = await app.request(`/api/files?limit=500`, { headers: authHeaders(ctx) });
    expect(over.status).toBe(400);
    expect(((await over.json()) as { param?: string }).param).toBe("limit");
    const inRange = await app.request(`/api/files?limit=50`, { headers: authHeaders(ctx) });
    expect(inRange.status).toBe(200);
  });

  // -------------------------------------------------------------------------
  // Chaining protection — file_links + detach-or-delete on container teardown
  // -------------------------------------------------------------------------

  it("detaches a consumed file when its producer's runs are deleted (chaining survives)", async () => {
    // Producer package P, run A produces docX. A separate consumer run B (a
    // different package, so it is NOT in the deleted set) consumes docX — recorded
    // as a file_links row.
    await seedPackage({ id: "@chain/producer", orgId: ctx.orgId });
    await seedPackage({ id: "@chain/consumer", orgId: ctx.orgId });
    const runA = await seedRunRow(scope, { packageId: "@chain/producer" });
    const runB = await seedRunRow(scope, { packageId: "@chain/consumer" });
    // Published with the run's attribution, exactly as `runs-events.ts` does
    // (`getRunAttribution` → `createFileFromStream`) — the mirroring invariant
    // the detached-visibility check below rests on.
    const { row: docX } = await publishStream(scope, runA, "shared.txt", "shared bytes", {
      userId: runOwner,
      endUserId: null,
    });
    await db.insert(fileLinks).values({ fileId: docX.id, consumerRunId: runB, orgId: ctx.orgId });

    const usedBefore = await orgBytesUsed(ctx.orgId);

    await endRun(runA);
    await deletePackageRuns(scope, "@chain/producer");

    // Producer run gone; docX survives, DETACHED (both containers NULL), bytes +
    // counter untouched, and still resolvable for the member who produced it.
    const [gone] = await db.select().from(runs).where(eq(runs.id, runA));
    expect(gone).toBeUndefined();
    const [row] = await db.select().from(files).where(eq(files.id, docX.id));
    expect(row).toBeDefined();
    expect(row!.runId).toBeNull();
    expect(row!.chatSessionId).toBeNull();
    // The teardown drops the container, never the attribution — that is what
    // keeps the ownership question answerable once the run is gone.
    expect(row!.userId).toBe(runOwner);
    expect(await orgBytesUsed(ctx.orgId)).toBe(usedBefore);
    const resolved = await resolveInSpace(scope, userActor, docX.id, NO_GRANTS);
    expect(resolved?.row.id).toBe(docX.id);
    expect((await listFilesIn(scope, userActor, {}, NO_GRANTS)).data.map((d) => d.id)).toContain(
      docX.id,
    );
    // Detaching must not WIDEN: a member who could not read the producing run
    // still cannot read its deliverable once the run is deleted — neither by id
    // nor in the gallery.
    const stranger = await createTestUser({ email: "stranger@producer.test" });
    await addOrgMember(ctx.orgId, stranger.id, "member");
    const strangerActor: Actor = { type: "user", id: stranger.id };
    expect(await resolveInSpace(scope, strangerActor, docX.id, NO_GRANTS)).toBeNull();
    expect(
      (await listFilesIn(scope, strangerActor, {}, NO_GRANTS)).data.map((d) => d.id),
    ).not.toContain(docX.id);
    // …and must not NARROW either: the supervision grant that read the run
    // reads the detached deliverable on the same terms.
    expect((await resolveInSpace(scope, strangerActor, docX.id, READS_EVERY_RUN))?.row.id).toBe(
      docX.id,
    );
    expect(
      (await listFilesIn(scope, strangerActor, {}, READS_EVERY_RUN)).data.map((d) => d.id),
    ).toContain(docX.id);
    // The consumer run + its link are untouched — a rerun still finds the doc.
    const links = await db.select().from(fileLinks).where(eq(fileLinks.fileId, docX.id));
    expect(links).toHaveLength(1);
  });

  it("a file published while its runs are being deleted leaves no orphan and no over-count", async () => {
    // The publish path and the runs teardown both serialize on the org row lock,
    // so a file published DURING the delete either lands before the
    // enumeration (and is detach-or-deleted with it) or fails its FK against the
    // by-then-deleted run. When the teardown and the delete were two separate
    // transactions, a file landing between them was destroyed by the FK
    // cascade with NO outbox job (bytes stranded) and NO counter decrement.
    await seedPackage({ id: "@chain/race", orgId: ctx.orgId });
    const runId = await seedRunRow(scope, { packageId: "@chain/race" });
    const { row: existing } = await publishStream(scope, runId, "before.txt", "before bytes");
    // Terminal BEFORE the race — `deletePackageRuns` refuses a package with an
    // active run, and a still-live sidecar publishing after the terminal
    // transition is precisely the shape this test is about (an at-least-once
    // retry of the end-of-run publication sweep).
    await endRun(runId);

    // Both legs start in the same tick — no `setTimeout` handicap. A sleep here
    // would let the delete finish first whenever it happens to be fast, quietly
    // degrading the "race" into a sequential case that proves nothing.
    //
    // The raced publish may legitimately fail (its run row is being deleted
    // underneath it), so its rejection is captured rather than thrown — but it
    // is captured with its identity intact and asserted on below, instead of
    // being blanket-swallowed by `.catch(() => null)`.
    const [deleteResult, racedResult] = await Promise.allSettled([
      deletePackageRuns(scope, "@chain/race"),
      publishStream(scope, runId, "during.txt", "during bytes"),
    ]);
    // The delete leg must genuinely have run: with the run terminal there is
    // nothing legitimate for it to refuse, and a swallowed rejection here would
    // leave the rest of this test asserting about a delete that never happened.
    expect(deleteResult.status).toBe("fulfilled");
    const raced = racedResult.status === "fulfilled" ? racedResult.value : null;
    if (racedResult.status === "rejected") {
      // Only a lost race is acceptable: the run vanished mid-publish. Any other
      // failure (a bug in publishStream, a ReferenceError) must surface.
      const reason = racedResult.reason as { status?: number; message?: string };
      const text = `${reason?.message ?? ""}`;
      expect(
        reason?.status === 404 || reason?.status === 409 || /run|foreign key|not found/i.test(text),
      ).toBe(true);
    }

    // Whichever order won, the counter matches the surviving rows exactly.
    const surviving = await db.select().from(files).where(eq(files.orgId, ctx.orgId));
    expect(await orgBytesUsed(ctx.orgId)).toBe(surviving.reduce((sum, d) => sum + d.size, 0));

    // …and no published object is left behind without its row. Drain the outbox,
    // then every object whose row is gone must be gone too.
    await processStorageDeletionJobs();
    const survivingKeys = new Set(surviving.map((d) => d.storageKey));
    const published = [existing.storageKey, raced?.row.storageKey].filter(
      (k): k is string => typeof k === "string",
    );
    for (const storageKey of published) {
      const [bucket, ...rest] = storageKey.split("/");
      const stream = await downloadStream(bucket!, rest.join("/"));
      if (survivingKeys.has(storageKey)) expect(stream).not.toBeNull();
      else expect(stream).toBeNull();
    }
  });

  it("deleteEndUser detaches a file a live run still consumes, and deletes the rest", async () => {
    const eu = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
    const producer = await seedRunRow(scope, { endUserId: eu.id });
    const { row: consumed } = await publishStream(scope, producer, "kept.txt", "kept bytes", {
      userId: null,
      endUserId: eu.id,
    });
    const { row: unconsumed } = await publishStream(scope, producer, "gone.txt", "gone bytes", {
      userId: null,
      endUserId: eu.id,
    });
    // A live run consumes the first one — `runs.end_user_id` is SET NULL, so this
    // consumer survives the end-user deletion and its input must survive too.
    const consumer = await seedRunRow(scope, { endUserId: eu.id });
    await db
      .insert(fileLinks)
      .values({ fileId: consumed.id, consumerRunId: consumer, orgId: ctx.orgId });

    await deleteEndUser(scope, eu.id);

    // Detached, not destroyed: the row (and its bytes) survive with only the
    // attribution dropped. Relying on the `files.end_user_id` FK cascade
    // used to delete it outright, breaking every later `rerun_from`.
    const [kept] = await db.select().from(files).where(eq(files.id, consumed.id));
    expect(kept).toBeDefined();
    expect(kept!.endUserId).toBeNull();
    expect(await db.select().from(fileLinks).where(eq(fileLinks.fileId, consumed.id))).toHaveLength(
      1,
    );

    // The unconsumed one is deleted through the same primitive: row gone,
    // counter folded back to exactly the surviving file, outbox job queued.
    expect(await db.select().from(files).where(eq(files.id, unconsumed.id))).toHaveLength(0);
    expect(await orgBytesUsed(ctx.orgId)).toBe(kept!.size);
    const [, ...rest] = unconsumed.storageKey.split("/");
    expect(
      await db
        .select()
        .from(storageDeletionJobs)
        .where(eq(storageDeletionJobs.storageKey, rest.join("/"))),
    ).toHaveLength(1);
  });

  it("deletes an unconsumed file when its runs are deleted (row + counter + storage)", async () => {
    await seedPackage({ id: "@chain/solo", orgId: ctx.orgId });
    const runA = await seedRunRow(scope, { packageId: "@chain/solo" });
    const { row: docX } = await publishStream(scope, runA, "orphan.txt", "orphan bytes");
    const [bucket, ...rest] = docX.storageKey.split("/");
    expect(await downloadStream(bucket!, rest.join("/"))).not.toBeNull();

    await endRun(runA);
    await deletePackageRuns(scope, "@chain/solo");

    const [row] = await db.select().from(files).where(eq(files.id, docX.id));
    expect(row).toBeUndefined();
    expect(await orgBytesUsed(ctx.orgId)).toBe(0);
    // The storage object is purged asynchronously via the transactional deletion
    // outbox: the row delete enqueued a deletion job in the same tx (so the
    // object can't be silently orphaned), and the background worker performs the
    // physical delete. The object is still present until the worker runs.
    const jobs = await db
      .select()
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.storageKey, rest.join("/")));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.reason).toBe("file_deleted");
    expect(await downloadStream(bucket!, rest.join("/"))).not.toBeNull();
    // Draining the worker removes the object.
    await processStorageDeletionJobs();
    expect(await downloadStream(bucket!, rest.join("/"))).toBeNull();
  });

  it("detaches a chat-session file consumed by a run when the session is deleted", async () => {
    // A chat-session user_upload consumed by a run (link row). Deleting the
    // session detaches the doc (kept) rather than cascade-deleting it.
    const sessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({
      id: sessionId,
      orgId: ctx.orgId,
      userId: ctx.user.id,
    });
    const up = await stageUpload(scope, ctx.user.id, "att.txt", new TextEncoder().encode("attach"));
    const doc = await createFileFromUpload(scope, userActor, up, { chatSessionId: sessionId });
    const runB = await seedRunRow(scope);
    await db.insert(fileLinks).values({ fileId: doc.id, consumerRunId: runB, orgId: ctx.orgId });

    const usedBefore = await orgBytesUsed(ctx.orgId);
    await detachOrDeleteContainedFiles({ chatSessionId: sessionId, orgId: ctx.orgId });

    const [row] = await db.select().from(files).where(eq(files.id, doc.id));
    expect(row).toBeDefined();
    expect(row!.chatSessionId).toBeNull();
    expect(row!.runId).toBeNull();
    expect(await orgBytesUsed(ctx.orgId)).toBe(usedBefore);
    // Conservative invariant: a detached `user_upload` stays creator-only FULLY
    // (metadata included) — deletion must not widen it. The creator still resolves
    // + downloads it; another member cannot resolve it at all (404-null), and it
    // does not appear in that member's list, while it stays in the creator's.
    const creatorActor: Actor = { type: "user", id: ctx.user.id };
    const asCreator = await resolveInSpace(scope, creatorActor, doc.id, NO_GRANTS);
    expect(asCreator?.row.id).toBe(doc.id);
    expect(asCreator?.capabilities.download).toBe(true);
    expect((await listFilesIn(scope, creatorActor, {}, NO_GRANTS)).data.map((d) => d.id)).toContain(
      doc.id,
    );

    const stranger = await createTestUser({ email: "stranger@chain.test" });
    await addOrgMember(ctx.orgId, stranger.id, "member");
    const strangerActor: Actor = { type: "user", id: stranger.id };
    expect(await resolveInSpace(scope, strangerActor, doc.id, NO_GRANTS)).toBeNull();
    expect(
      (await listFilesIn(scope, strangerActor, {}, NO_GRANTS)).data.map((d) => d.id),
    ).not.toContain(doc.id);
  });

  it("runs the same statements, however many detached files there are", async () => {
    const reader = await seedRunRow(scope);
    /** What releasing `count` detached files, and as many a run still reads, executes. */
    const sqlFor = async (count: number): Promise<string[]> => {
      const detachedIds: string[] = [];
      for (let n = 0; n < count; n++) {
        const runId = await seedRunRow(scope);
        const { row: dropped } = await publishStream(scope, runId, "dropped.txt", "a");
        const { row: kept } = await publishStream(scope, runId, "kept.txt", "b");
        await db
          .insert(fileLinks)
          .values({ fileId: kept.id, consumerRunId: reader, orgId: ctx.orgId });
        await db.update(files).set({ runId: null }).where(eq(files.runId, runId));
        detachedIds.push(dropped.id, kept.id);
      }
      const statements = await statementsOf(() =>
        detachOrDeleteContainedFiles({ detachedIds, orgId: ctx.orgId }),
      );
      return statements
        .map((statement) => statement.sql)
        .filter((text) => !text.startsWith('insert into "storage_deletion_jobs"'));
    };

    expect(await sqlFor(3)).toEqual(await sqlFor(1));
    expect(await db.$count(files)).toBe(4);
  });

  it("a consumer run in another space protects a file from none of its own space's deletions", async () => {
    const other = await seedSpace({ orgId: ctx.orgId, name: "Ailleurs" });
    const otherScope = { orgId: ctx.orgId, spaceId: other.id };
    const link = async (fileId: string, inScope: typeof scope) =>
      db
        .insert(fileLinks)
        .values({ fileId, consumerRunId: await seedRunRow(inScope), orgId: ctx.orgId });
    const exists = async (fileId: string) =>
      (await db.select().from(files).where(eq(files.id, fileId))).length === 1;

    // Explicit delete: a link from another space is no claim (no 409).
    const { row: borrowed } = await publishStream(scope, await seedRunRow(scope), "a.txt", "a");
    await link(borrowed.id, otherScope);
    await deleteFile(scope, borrowed.id);
    expect(await exists(borrowed.id)).toBe(false);

    // Retention sweep: only a same-space consumer keeps an expired file.
    const { row: expiring } = await publishStream(scope, await seedRunRow(scope), "e.txt", "e");
    const { row: kept } = await publishStream(scope, await seedRunRow(scope), "k.txt", "k");
    await link(expiring.id, otherScope);
    await link(kept.id, scope);
    await db
      .update(files)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(inArray(files.id, [expiring.id, kept.id]));
    expect(await cleanupExpiredFiles()).toBe(1);
    expect(await exists(expiring.id)).toBe(false);
    expect(await exists(kept.id)).toBe(true);

    // Conversation teardown: an upload a run of another space consumed dies with it; one a
    // run of its own space consumed is detached and kept.
    const sessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({ id: sessionId, orgId: ctx.orgId, userId: ctx.user.id });
    const attach = async (name: string) =>
      createFileFromUpload(
        scope,
        userActor,
        await stageUpload(scope, ctx.user.id, name, new TextEncoder().encode(name)),
        { chatSessionId: sessionId },
      );
    const lent = await attach("lent.txt");
    const used = await attach("used.txt");
    await link(lent.id, otherScope);
    await link(used.id, scope);
    await detachOrDeleteContainedFiles({ chatSessionId: sessionId, orgId: ctx.orgId });
    expect(await exists(lent.id)).toBe(false);
    const [detached] = await db.select().from(files).where(eq(files.id, used.id));
    expect(detached?.chatSessionId).toBeNull();
  });

  it("deletes an unconsumed chat-session file when the session is deleted", async () => {
    const sessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({
      id: sessionId,
      orgId: ctx.orgId,
      userId: ctx.user.id,
    });
    const up = await stageUpload(scope, ctx.user.id, "solo.txt", new TextEncoder().encode("solo"));
    const doc = await createFileFromUpload(scope, userActor, up, { chatSessionId: sessionId });

    await detachOrDeleteContainedFiles({ chatSessionId: sessionId, orgId: ctx.orgId });

    const [row] = await db.select().from(files).where(eq(files.id, doc.id));
    expect(row).toBeUndefined();
    expect(await orgBytesUsed(ctx.orgId)).toBe(0);
  });

  it("rejects a file with both containers set (chk_files_single_container)", async () => {
    const runId = await seedRunRow(scope);
    const sessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({
      id: sessionId,
      orgId: ctx.orgId,
      userId: ctx.user.id,
    });
    await expect(
      (async () =>
        db.insert(files).values({
          id: `file_${crypto.randomUUID()}`,
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          purpose: "agent_output",
          runId,
          chatSessionId: sessionId,
          storageKey: "files/x/y/z.txt",
          name: "z.txt",
          mime: "text/plain",
          size: 3,
          sha256: "abc",
        }))(),
    ).rejects.toThrow();

    // Pin the rejection to the CHECK under test. A bare `.toThrow()` also
    // passes on an FK violation, a NOT NULL violation, or a renamed column —
    // i.e. it would keep passing if the constraint were dropped entirely.
    // Drizzle wraps the driver error, so the constraint name is on the cause.
    let error: unknown;
    try {
      await db.insert(files).values({
        id: `file_${crypto.randomUUID()}`,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        purpose: "agent_output",
        runId,
        chatSessionId: sessionId,
        storageKey: "files/x/y/z2.txt",
        name: "z2.txt",
        mime: "text/plain",
        size: 3,
        sha256: "abc",
      });
    } catch (err) {
      error = err;
    }
    expect(error).toBeDefined();
    const cause = (error as { cause?: { message?: string; constraint?: string } }).cause;
    const text = `${(error as Error).message} ${cause?.message ?? ""} ${cause?.constraint ?? ""}`;
    expect(text).toContain("chk_files_single_container");
  });

  it("createRun atomically records consumption links", async () => {
    const producerRun = await seedRunRow(scope);
    const { row: doc } = await publishStream(scope, producerRun, "src.txt", "src");
    const pkg = await seedPackage({ id: "@chain/atomic", orgId: ctx.orgId });
    const consumerRun = `run_${crypto.randomUUID()}`;

    await createRunState(scope, {
      id: consumerRun,
      packageId: pkg.id,
      actor: userActor,
      input: { source: `appfile://${doc.id}` },
      modelId: null,
      inferenceRoute: null,
      consumedFileIds: [doc.id, doc.id],
    });

    const links = await db.select().from(fileLinks).where(eq(fileLinks.consumerRunId, consumerRun));
    expect(links).toHaveLength(1);
    expect(links[0]!.fileId).toBe(doc.id);
  });

  it("createRun fails atomically when an input file is unavailable", async () => {
    const pkg = await seedPackage({ id: "@chain/missing", orgId: ctx.orgId });
    const consumerRun = `run_${crypto.randomUUID()}`;
    const missingFileId = `file_${crypto.randomUUID()}`;

    try {
      await createRunState(scope, {
        id: consumerRun,
        packageId: pkg.id,
        actor: userActor,
        input: { source: `appfile://${missingFileId}` },
        modelId: null,
        inferenceRoute: null,
        consumedFileIds: [missingFileId],
      });
      throw new Error("expected createRunState to reject");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("file_unavailable");
    }

    expect((await db.select().from(runs).where(eq(runs.id, consumerRun))).length).toBe(0);
  });

  it("createRun goes without a file given back that was deleted meanwhile", async () => {
    const { row: kept } = await publishStream(scope, await seedRunRow(scope), "kept.txt", "kept");
    const pkg = await seedPackage({ id: "@chain/continued", orgId: ctx.orgId });
    const consumerRun = `run_${crypto.randomUUID()}`;
    await createRunState(scope, {
      id: consumerRun,
      packageId: pkg.id,
      actor: userActor,
      input: {},
      modelId: null,
      inferenceRoute: null,
      givenBackFileIds: [kept.id, `file_${crypto.randomUUID()}`],
    });
    const links = await db.select().from(fileLinks).where(eq(fileLinks.consumerRunId, consumerRun));
    expect(links.map((link) => link.fileId)).toEqual([kept.id]);
  });

  it("reconciles a drifted org byte counter from authoritative file rows", async () => {
    const runId = await seedRunRow(scope);
    const { row: doc } = await publishStream(scope, runId, "counted.txt", "123456");
    await db
      .update(organizations)
      .set({ filesBytesUsed: doc.size + 999 })
      .where(eq(organizations.id, ctx.orgId));

    expect(await reconcileOrgFileBytes()).toBe(1);
    expect(await orgBytesUsed(ctx.orgId)).toBe(doc.size);
    expect(await reconcileOrgFileBytes()).toBe(0);
  });

  it("the file GC repairs the counters on its second pass, not on the one at start", async () => {
    await db
      .update(organizations)
      .set({ filesBytesUsed: 999 })
      .where(eq(organizations.id, ctx.orgId));
    const job = fileGcJob();
    const { signal } = new AbortController();

    await job.run(signal);
    expect(await orgBytesUsed(ctx.orgId)).toBe(999);
    await job.run(signal);
    expect(await orgBytesUsed(ctx.orgId)).toBe(0);
  });

  it("the file GC starts no batch and repairs no counter once told to stop", async () => {
    const runId = await seedRunRow(scope);
    const { row: doc } = await publishStream(scope, runId, "expired.txt", "123456");
    await db
      .update(files)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(files.id, doc.id));
    await db
      .update(organizations)
      .set({ filesBytesUsed: 999 })
      .where(eq(organizations.id, ctx.orgId));
    const job = fileGcJob();

    await job.run(AbortSignal.abort());
    await job.run(AbortSignal.abort());
    expect(await db.select().from(files).where(eq(files.id, doc.id))).toHaveLength(1);
    expect(await orgBytesUsed(ctx.orgId)).toBe(999);
  });

  it("a detached file is not readable by another end-user", async () => {
    const euOwner = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
    const euOther = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
    const ownerActor: Actor = { type: "end_user", id: euOwner.id };

    // An end-user's run produces a doc; a live consumer keeps it alive on delete.
    await seedPackage({ id: "@chain/eu", orgId: ctx.orgId });
    const runA = await seedRunRow(scope, { packageId: "@chain/eu", endUserId: euOwner.id });
    const { row: doc } = await publishStream(scope, runA, "eu.txt", "eu bytes", {
      userId: null,
      endUserId: euOwner.id,
    });
    const runB = await seedRunRow(scope, { endUserId: euOwner.id });
    await db.insert(fileLinks).values({ fileId: doc.id, consumerRunId: runB, orgId: ctx.orgId });

    await endRun(runA);
    await deletePackageRuns(scope, "@chain/eu");

    // Detached now. The owning end-user still resolves it; another end-user cannot
    // (the detached-branch end-user guard mirrors the run-container guard).
    const [row] = await db.select().from(files).where(eq(files.id, doc.id));
    expect(row!.runId).toBeNull();
    const asOwner = await resolveInSpace(scope, ownerActor, doc.id, NO_GRANTS);
    expect(asOwner?.row.id).toBe(doc.id);
    const asOther = await resolveInSpace(
      scope,
      { type: "end_user", id: euOther.id },
      doc.id,
      NO_GRANTS,
    );
    expect(asOther).toBeNull();
  });

  // -------------------------------------------------------------------------
  // Per-org file storage limit (Phase 5)
  // -------------------------------------------------------------------------

  it("NULL org limit + env quota unset → unlimited (write succeeds past any small bound)", async () => {
    // No per-org override, no env quota → effective limit is undefined
    // (unlimited). A 40-byte write that would trip an 8-byte quota still lands.
    const runId = await seedRunRow(scope);
    const up = await stageUpload(
      scope,
      ctx.user.id,
      "big.txt",
      new TextEncoder().encode("forty bytes of durable content here-oo!!"),
    );
    const doc = await createFileFromUpload(scope, userActor, up, { runId });
    expect(doc.size).toBe(40);
    expect(await orgBytesUsed(ctx.orgId)).toBe(40);
  });

  it("org limit BELOW env quota → org limit wins (write rejected at the org limit)", async () => {
    // env quota 1000 is generous; the org override (8) is the binding ceiling.
    await withEnv("ORG_STORAGE_QUOTA_BYTES", "1000", async () => {
      await setOrgFileStorageLimit(ctx.orgId, 8);
      const runId = await seedRunRow(scope);
      const up = await stageUpload(
        scope,
        ctx.user.id,
        "over.txt",
        new TextEncoder().encode("eighteen bytes!!!!"),
      );
      await expect(createFileFromUpload(scope, userActor, up, { runId })).rejects.toMatchObject({
        status: 403,
        code: "storage_limit_exceeded",
      });
      expect(await orgBytesUsed(ctx.orgId)).toBe(0);
    });
  });

  it("org limit ABOVE env quota → org limit wins (write allowed past the env quota)", async () => {
    // env quota 8 would reject an 18-byte write, but the org override (1000)
    // supersedes it — the write lands.
    await withEnv("ORG_STORAGE_QUOTA_BYTES", "8", async () => {
      await setOrgFileStorageLimit(ctx.orgId, 1000);
      const runId = await seedRunRow(scope);
      const up = await stageUpload(
        scope,
        ctx.user.id,
        "ok.txt",
        new TextEncoder().encode("eighteen bytes!!!!"),
      );
      const doc = await createFileFromUpload(scope, userActor, up, { runId });
      expect(doc.size).toBe(18);
      expect(await orgBytesUsed(ctx.orgId)).toBe(18);
    });
  });

  it("setFileStorageLimit: set, clear (null), unknown org (404), negative (400)", async () => {
    // Set an override, then read it back off the row.
    await setOrgFileStorageLimit(ctx.orgId, 4096);
    const [afterSet] = await db
      .select({ limit: organizations.filesBytesLimit })
      .from(organizations)
      .where(eq(organizations.id, ctx.orgId));
    expect(afterSet!.limit).toBe(4096);

    // Clear it (back to env default).
    await setOrgFileStorageLimit(ctx.orgId, null);
    const [afterClear] = await db
      .select({ limit: organizations.filesBytesLimit })
      .from(organizations)
      .where(eq(organizations.id, ctx.orgId));
    expect(afterClear!.limit).toBeNull();

    // Unknown org → typed not-found.
    await expect(
      setOrgFileStorageLimit("00000000-0000-0000-0000-000000000000", 10),
    ).rejects.toMatchObject({ status: 404 });

    // Negative / non-integer → rejected (400), the row untouched.
    await expect(setOrgFileStorageLimit(ctx.orgId, -1)).rejects.toMatchObject({ status: 400 });
    await expect(setOrgFileStorageLimit(ctx.orgId, 1.5)).rejects.toMatchObject({ status: 400 });
  });

  it("downgrade (used > limit): existing docs intact, new write 403, delete then re-write allowed", async () => {
    // Fill the org to 30 bytes across two docs, then set a limit BELOW that.
    const runId = await seedRunRow(scope);
    const up1 = await stageUpload(
      scope,
      ctx.user.id,
      "keep-a.txt",
      new TextEncoder().encode("fifteen bytes!!"),
    );
    const docA = await createFileFromUpload(scope, userActor, up1, { runId });
    const up2 = await stageUpload(
      scope,
      ctx.user.id,
      "keep-b.txt",
      new TextEncoder().encode("fifteen bytes!!"),
    );
    const docB = await createFileFromUpload(scope, userActor, up2, { runId });
    expect(await orgBytesUsed(ctx.orgId)).toBe(30);

    // Downgrade below current usage.
    await setOrgFileStorageLimit(ctx.orgId, 20);

    // Existing files are NEVER auto-deleted — still resolvable + downloadable.
    const resolvedA = await resolveInSpace(scope, userActor, docA.id, NO_GRANTS);
    expect(resolvedA?.capabilities.download).toBe(true);
    const listed = await listFilesIn(scope, userActor, {}, NO_GRANTS);
    expect(listed.data.map((d) => d.id)).toContain(docA.id);

    // A NEW write is rejected while used (30) ≥ limit (20).
    const up3 = await stageUpload(scope, ctx.user.id, "new.txt", new TextEncoder().encode("x"));
    await expect(createFileFromUpload(scope, userActor, up3, { runId })).rejects.toMatchObject({
      status: 403,
      code: "storage_limit_exceeded",
    });

    // Deletes still work (they decrement) — free docB's 15 bytes.
    await deleteFile(scope, docB.id);
    expect(await orgBytesUsed(ctx.orgId)).toBe(15);

    // Now under the limit (15 < 20), a small new write is allowed again.
    const up4 = await stageUpload(scope, ctx.user.id, "again.txt", new TextEncoder().encode("ok"));
    const docC = await createFileFromUpload(scope, userActor, up4, { runId });
    expect(docC.size).toBe(2);
    expect(await orgBytesUsed(ctx.orgId)).toBe(17);
  });

  it("FOR UPDATE re-check against the org limit: two concurrent writes, only the one that fits commits", async () => {
    // Org limit 15; two 10-byte publishes cannot both land. The org `FOR UPDATE`
    // lock serialises the commit-time re-check (the run-output cap default is far
    // larger, so the org limit is the binding constraint) → exactly one commits,
    // the loser gets a 403 storage_limit_exceeded.
    await setOrgFileStorageLimit(ctx.orgId, 15);
    const runId = await seedRunRow(scope);
    const results = await Promise.allSettled([
      publishStream(scope, runId, "a.txt", "0123456789"),
      publishStream(scope, runId, "b.txt", "abcdefghij"),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      status: 403,
      code: "storage_limit_exceeded",
    });
    const rows = await db.select().from(files).where(eq(files.runId, runId));
    expect(rows).toHaveLength(1);
    expect(await orgBytesUsed(ctx.orgId)).toBe(10);
  });
});
