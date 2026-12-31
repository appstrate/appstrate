// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for Phase 6 upload hardening:
 *  - ownership gate on peek/consume (a non-creator is a 404),
 *  - client SHA-256 integrity (proxy-sink verify + consume-time verify),
 *  - the createUpload staging budget (per-actor active count, per-org bytes).
 *
 * Real Postgres + filesystem storage; the consume sink hashes like production
 * so the checksum path is exercised end-to-end.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { uploads } from "@appstrate/db/schema";
import { _resetCacheForTesting } from "@appstrate/env";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedEndUser } from "../../helpers/seed.ts";
import {
  createUpload,
  consumeUploadStream,
  peekUploads,
  writeProxyUploadContent,
  type UploadStreamSink,
} from "../../../src/services/uploads.ts";
import {
  uploadFile as storagePut,
  fileExists as storageExists,
  downloadStream as storageDownload,
} from "@appstrate/db/storage";
import type { Actor } from "@appstrate/connect";
import { verifyFsUploadToken } from "@appstrate/core/storage-fs";

const UPLOAD_BUCKET = "uploads";
const PDF_BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a]); // %PDF-1.4\n

function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** Consume sink that hashes + counts like the run-workspace / materialize sinks. */
const hashingSink: UploadStreamSink = async (stream) => {
  const hasher = new Bun.CryptoHasher("sha256");
  let bytes = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    hasher.update(value);
  }
  return { bytes, sniffedMime: undefined, sha256: hasher.digest("hex") };
};

async function seedUpload(
  ctx: { orgId: string; spaceId: string },
  opts: {
    id: string;
    createdBy?: string | null;
    endUserId?: string | null;
    sha256?: string | null;
    bytes?: Buffer;
    mime?: string;
  },
): Promise<string> {
  const bytes = opts.bytes ?? PDF_BYTES;
  const storagePath = `${ctx.spaceId}/${opts.id}/file.pdf`;
  await storagePut(UPLOAD_BUCKET, storagePath, bytes);
  await db.insert(uploads).values({
    id: opts.id,
    orgId: ctx.orgId,
    spaceId: ctx.spaceId,
    createdBy: opts.createdBy ?? null,
    endUserId: opts.endUserId ?? null,
    sha256: opts.sha256 ?? null,
    storageKey: `${UPLOAD_BUCKET}/${storagePath}`,
    name: "file.pdf",
    mime: opts.mime ?? "application/octet-stream",
    size: bytes.length,
    expiresAt: new Date(Date.now() + 900 * 1000),
  });
  return opts.id;
}

async function withEnv(entries: Record<string, string>, fn: () => Promise<void>): Promise<void> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(entries)) {
    prev[k] = process.env[k];
    process.env[k] = v;
  }
  _resetCacheForTesting();
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    _resetCacheForTesting();
  }
}

describe("upload ownership gate (peek + consume)", () => {
  let ctx: TestContext;
  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "own" });
  });

  it("a non-creator same-org actor is rejected as not-found; the creator succeeds", async () => {
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const creator: Actor = { type: "user", id: ctx.user.id };
    const stranger: Actor = { type: "user", id: "u_stranger" };
    await seedUpload(scope, { id: "upl_own_1", createdBy: ctx.user.id });

    // peek — stranger 404
    await expect(
      peekUploads([{ id: "upl_own_1" }], { ...scope, actor: stranger }),
    ).rejects.toMatchObject({
      status: 404,
    });

    // consume — stranger 404, and the upload is NOT claimed (bytes intact)
    await expect(
      consumeUploadStream("upl_own_1", { ...scope, actor: stranger }, hashingSink),
    ).rejects.toMatchObject({ status: 404 });
    const [afterStranger] = await db.select().from(uploads).where(eq(uploads.id, "upl_own_1"));
    expect(afterStranger!.consumedAt).toBeNull();

    // creator peek + consume succeed
    const metas = await peekUploads([{ id: "upl_own_1" }], { ...scope, actor: creator });
    expect(metas.get("upl_own_1")).toBeDefined();
    const meta = await consumeUploadStream("upl_own_1", { ...scope, actor: creator }, hashingSink);
    expect(meta.size).toBe(PDF_BYTES.length);
  });

  it("an end-user creator is matched by endUserId, not createdBy", async () => {
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const aliceEu = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
    const bobEu = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
    await seedUpload(scope, { id: "upl_eu_1", endUserId: aliceEu.id });
    const alice: Actor = { type: "end_user", id: aliceEu.id };
    const bob: Actor = { type: "end_user", id: bobEu.id };

    await expect(peekUploads([{ id: "upl_eu_1" }], { ...scope, actor: bob })).rejects.toMatchObject(
      {
        status: 404,
      },
    );
    expect((await peekUploads([{ id: "upl_eu_1" }], { ...scope, actor: alice })).size).toBe(1);
  });

  it("an upload with no recorded owner belongs to nobody", async () => {
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const actor: Actor = { type: "user", id: ctx.user.id };
    await seedUpload(scope, { id: "upl_ownerless_1" });

    await expect(
      peekUploads([{ id: "upl_ownerless_1" }], { ...scope, actor }),
    ).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      consumeUploadStream("upl_ownerless_1", { ...scope, actor }, hashingSink),
    ).rejects.toMatchObject({ status: 404 });
    const [row] = await db.select().from(uploads).where(eq(uploads.id, "upl_ownerless_1"));
    expect(row!.consumedAt).toBeNull();
  });
});

describe("upload SHA-256 integrity", () => {
  let ctx: TestContext;
  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "sha" });
  });

  it("proxy sink accepts matching bytes and rejects a mismatch (no visible object)", async () => {
    const good = new Uint8Array([1, 2, 3, 4, 5]);
    const path = `${ctx.defaultSpaceId}/upl_sha_ok/blob`;
    const key = `${UPLOAD_BUCKET}/${path}`;
    await writeProxyUploadContent(
      key,
      new Blob([good]).stream(),
      good.byteLength,
      0,
      sha256Hex(good),
    );
    expect(await storageExists(UPLOAD_BUCKET, path)).toBe(true);

    // Mismatched: declare the hash of `good` but stream different bytes.
    const badPath = `${ctx.defaultSpaceId}/upl_sha_bad/blob`;
    const badKey = `${UPLOAD_BUCKET}/${badPath}`;
    const bad = new Uint8Array([9, 9, 9, 9, 9]);
    await expect(
      writeProxyUploadContent(badKey, new Blob([bad]).stream(), bad.byteLength, 0, sha256Hex(good)),
    ).rejects.toMatchObject({ status: 400, code: "checksum_mismatch" });
    // Object removed before it could be consumed.
    expect(await storageExists(UPLOAD_BUCKET, badPath)).toBe(false);
  });

  it("consume rejects when the streamed hash disagrees with the row's declared sha256", async () => {
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const actor: Actor = { type: "user", id: ctx.user.id };
    // Row claims a sha256 that does NOT match the stored PDF bytes.
    await seedUpload(scope, {
      id: "upl_sha_consume",
      createdBy: ctx.user.id,
      sha256: sha256Hex(new Uint8Array([0, 0, 0])),
    });
    await expect(
      consumeUploadStream("upl_sha_consume", { ...scope, actor }, hashingSink),
    ).rejects.toMatchObject({ status: 400, code: "checksum_mismatch" });
    // First-consume rollback: the object was dropped so a re-PUT is possible.
    expect(
      await storageExists(UPLOAD_BUCKET, `${ctx.defaultSpaceId}/upl_sha_consume/file.pdf`),
    ).toBe(false);
  });

  it("consume passes when the declared sha256 matches the bytes", async () => {
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const actor: Actor = { type: "user", id: ctx.user.id };
    await seedUpload(scope, {
      id: "upl_sha_match",
      createdBy: ctx.user.id,
      sha256: sha256Hex(PDF_BYTES),
    });
    const meta = await consumeUploadStream("upl_sha_match", { ...scope, actor }, hashingSink);
    expect(meta.sha256).toBe(sha256Hex(PDF_BYTES));
    // Streamed bytes readable (retained for reuse).
    expect(
      await storageDownload(UPLOAD_BUCKET, `${ctx.defaultSpaceId}/upl_sha_match/file.pdf`),
    ).not.toBeNull();
  });
});

describe("createUpload staging budget", () => {
  let ctx: TestContext;
  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "budget" });
  });

  it("rejects the (N+1)th active upload for an actor (429)", async () => {
    await withEnv({ UPLOAD_MAX_ACTIVE_PER_ACTOR: "2" }, async () => {
      const base = {
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        mime: "application/pdf",
        size: 10,
      };
      await createUpload({ ...base, name: "a.pdf" });
      await createUpload({ ...base, name: "b.pdf" });
      await expect(createUpload({ ...base, name: "c.pdf" })).rejects.toMatchObject({
        status: 429,
        code: "upload_staging_limit_exceeded",
      });
    });
  });

  it("a consumed upload frees the per-actor budget immediately", async () => {
    // UPLOAD_MAX_ACTIVE_PER_ACTOR bounds OPEN staging slots — how many uploads
    // one principal may have awaiting bytes at once — not disk. Counting a
    // consumed upload's retained object here would turn "N concurrent" into "N
    // per ~25h" and make the gate's own advice ("consume … before staging
    // more") impossible to follow. Disk is the BYTE ceiling's job, asserted by
    // the next test.
    await withEnv({ UPLOAD_MAX_ACTIVE_PER_ACTOR: "1" }, async () => {
      const base = {
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        mime: "application/pdf",
        size: 10,
      };
      const first = await createUpload({ ...base, name: "a.pdf" });
      // Mark it consumed → the slot it held is released, even though its bytes
      // stay on disk for the reuse window.
      await db.update(uploads).set({ consumedAt: new Date() }).where(eq(uploads.id, first.id));
      await expect(createUpload({ ...base, name: "b.pdf" })).resolves.toMatchObject({
        object: "upload",
      });
    });
  });

  it("an expired unconsumed upload frees the per-actor budget", async () => {
    // The other half of "open slot": a staged upload whose PUT window elapsed
    // is not holding a slot either — nothing will ever arrive for it.
    await withEnv({ UPLOAD_MAX_ACTIVE_PER_ACTOR: "1" }, async () => {
      const base = {
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        mime: "application/pdf",
        size: 10,
      };
      const first = await createUpload({ ...base, name: "a.pdf" });
      await expect(createUpload({ ...base, name: "b.pdf" })).rejects.toMatchObject({
        status: 429,
        code: "upload_staging_limit_exceeded",
      });

      await db
        .update(uploads)
        .set({ expiresAt: new Date(Date.now() - 60_000) })
        .where(eq(uploads.id, first.id));
      await expect(createUpload({ ...base, name: "c.pdf" })).resolves.toMatchObject({
        object: "upload",
      });
    });
  });

  it("counts a consumed upload's retained bytes against the org staging ceiling", async () => {
    // The escape the byte ceiling had: stage to the limit, attach everything
    // (the ceiling filtered `consumed_at IS NULL`, so the total dropped to zero
    // while the objects stayed on disk for ~25h), delete the materialised files
    // as their creator so `files_bytes_used` returns to baseline — a clean slate
    // against every gate, with the bytes still there. Repeating that loop is
    // unbounded growth in a bucket `ORG_STORAGE_QUOTA_BYTES` does not cover: it
    // is checked only against `organizations.files_bytes_used`, which the
    // `files` table alone maintains.
    await withEnv(
      { UPLOAD_STAGING_MAX_BYTES_PER_ORG: "100", UPLOAD_MAX_ACTIVE_PER_ACTOR: "999" },
      async () => {
        const base = {
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          createdBy: ctx.user.id,
          mime: "application/pdf",
        };
        const first = await createUpload({ ...base, name: "a.pdf", size: 80 });
        await db.update(uploads).set({ consumedAt: new Date() }).where(eq(uploads.id, first.id));

        await expect(createUpload({ ...base, name: "b.pdf", size: 40 })).rejects.toMatchObject({
          status: 403,
          code: "storage_limit_exceeded",
        });

        // Once the bytes are reclaimable the budget returns — the ceiling
        // tracks what is on disk, it does not become a permanent debt.
        await db
          .update(uploads)
          .set({ consumedAt: new Date(Date.now() - 26 * 60 * 60 * 1000) })
          .where(eq(uploads.id, first.id));
        await expect(createUpload({ ...base, name: "c.pdf", size: 40 })).resolves.toMatchObject({
          object: "upload",
        });
      },
    );
  });

  it("rejects when the org active-bytes sum would be exceeded (403)", async () => {
    await withEnv(
      { UPLOAD_STAGING_MAX_BYTES_PER_ORG: "100", UPLOAD_MAX_ACTIVE_PER_ACTOR: "999" },
      async () => {
        const base = {
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          createdBy: ctx.user.id,
          mime: "application/pdf",
        };
        await createUpload({ ...base, name: "a.pdf", size: 80 });
        await expect(createUpload({ ...base, name: "b.pdf", size: 40 })).rejects.toMatchObject({
          status: 403,
          code: "storage_limit_exceeded",
        });
      },
    );
  });
});

describe("createUpload signed size", () => {
  let ctx: TestContext;
  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "signedsize" });
  });

  it("always signs the declared byte count — never an unbounded 0", async () => {
    // The sink binds `s` as both the mid-stream ceiling AND the exact size on
    // completion, so a token signed with 0 would be unusable rather than
    // unbounded. `createUpload` rejects `size <= 0` up front and signs
    // `min(size, max)`, which is the single reason the sink can drop the
    // `s > 0` special case entirely.
    const created = await createUpload({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      name: "sized.pdf",
      mime: "application/pdf",
      size: 42,
    });
    const token = new URL(created.url).searchParams.get("token");
    expect(token).toBeTruthy();
    const payload = verifyFsUploadToken(token!, process.env.UPLOAD_SIGNING_SECRET!);
    expect(payload?.s).toBe(42);
  });
});
