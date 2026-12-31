// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for the context files of a launch END TO END through
 * `resolveRequest`: they travel the path of every file a request names
 * (container ACL, byte + count caps, streaming into `files/`, `file_links`
 * consumption), and are recorded apart from the input.
 *
 * Drives it directly with a minimal fake Hono context (same harness as
 * `request-files-stream.test.ts`) so no run pipeline, Docker or LLM is involved.
 * Real Postgres + FS storage.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import type { Context } from "hono";
import { db } from "@appstrate/db/client";
import { runs, uploads } from "@appstrate/db/schema";
import { isNotNull } from "drizzle-orm";
import { truncateAll } from "../../helpers/db.ts";
import { withEnv } from "../../helpers/env.ts";
import { seedUpload } from "../../helpers/seed.ts";
import { createTestContext } from "../../helpers/auth.ts";
import { requestInputCaller } from "../../../src/services/request-files.ts";
import { resolveRequest } from "../../../src/services/request-resolution.ts";
import { createFileFromStream } from "../../../src/services/files.ts";
import { downloadRunFileStream } from "../../../src/services/run-workspace-storage.ts";
import { fileUri } from "@appstrate/core/file-uri";
import type { AgentManifest } from "../../../src/types/index.ts";

interface Scope {
  orgId: string;
  spaceId: string;
}

function fakeCtx(scope: Scope, userId: string): Context {
  return {
    get: (key: string) =>
      key === "orgId"
        ? scope.orgId
        : key === "spaceId"
          ? scope.spaceId
          : key === "space"
            ? { id: scope.spaceId }
            : key === "user"
              ? { id: userId }
              : key === "permissions"
                ? // Run inputs read file content, which asks `files:read` in the file's space.
                  new Set(["files:read"])
                : undefined,
    set: () => {},
  } as unknown as Context;
}

const INLINE = {
  agent: {
    id: "@inline/r-ctx",
    manifest: {
      name: "@inline/r-ctx",
      display_name: "Ctx",
      version: "0.0.0",
      type: "agent",
      schema_version: "0.1",
    } as unknown as AgentManifest,
  },
};

/**
 * A sibling run's published deliverable: an `agent_output` file. `userId` is
 * the principal that launched the sibling run — a run-contained file inherits
 * its run's read-ACL, so only that principal (or a `runs:read-all` holder)
 * reaches it.
 */
async function seedRunFile(
  scope: Scope,
  opts: { name: string; mime: string; content: string; userId: string },
): Promise<string> {
  const runId = `run_${crypto.randomUUID()}`;
  await db.insert(runs).values({
    id: runId,
    orgId: scope.orgId,
    spaceId: scope.spaceId,
    packageId: null,
    status: "success",
    userId: opts.userId,
  });
  const { row } = await createFileFromStream(
    scope,
    runId,
    { userId: opts.userId, endUserId: null },
    null,
    {
      name: opts.name,
      mime: opts.mime,
      body: new Blob([new TextEncoder().encode(opts.content)]).stream(),
    },
  );
  return row.id;
}

describe("resolveRequest — context files", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  it("streams every context file into the run workspace (heterogeneous mimes)", async () => {
    const ctx = await createTestContext({ orgSlug: "ctxdocs-ok" });
    const scope: Scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const jsonId = await seedRunFile(scope, {
      name: "research.json",
      mime: "application/json",
      content: '{"finding":"x"}',
      userId: ctx.user.id,
    });
    const mdId = await seedRunFile(scope, {
      name: "report.md",
      mime: "text/markdown",
      content: "# Report",
      userId: ctx.user.id,
    });

    const contextFiles = [fileUri(jsonId), fileUri(mdId)];
    const runId = `run_${crypto.randomUUID()}`;
    const parsed = await resolveRequest(
      requestInputCaller(fakeCtx(scope, ctx.user.id)),
      { input: undefined, contextFiles },
      runId,
      INLINE,
    );

    // Announced: the file metadata the prompt builder renders as
    // `./files/<workspaceName>` lines.
    expect(parsed.uploadedFiles).toHaveLength(2);
    expect(parsed.uploadedFiles!.map((f) => f.name).sort()).toEqual(["report.md", "research.json"]);
    expect(parsed.uploadedFiles!.map((f) => f.origin)).toEqual([
      { kind: "context" },
      { kind: "context" },
    ]);

    // Mounted: the bytes really landed in the run workspace.
    const stream = await downloadRunFileStream(runId, "research.json");
    expect(stream).not.toBeNull();
    expect(await new Response(stream!).text()).toBe('{"finding":"x"}');

    // Chained: every file is registered for a `file_links` row, which
    // `createRun` writes in the same transaction as the run.
    expect(parsed.consumedFiles!.map((file) => file.id).sort()).toEqual([jsonId, mdId].sort());

    // Their addresses are recorded apart from the input, which there is none of.
    expect(parsed.contextFiles).toEqual(contextFiles);
    expect(parsed.input).toBeUndefined();
  });

  /**
   * The copies run through `mapWithConcurrency` (same bounded pool as the
   * upload path), so more files than the pool width is the case that would
   * expose a concurrency bug: results landing out of order would pair a
   * file with ANOTHER file's workspace name, and the run would read the
   * wrong bytes under the name the prompt announces.
   *
   * Deliberately more files than `RUN_FILE_STREAM_CONCURRENCY` (4), and every
   * file holds its own index in its bytes so a swap is detectable.
   */
  it("materializes more files than the concurrency limit, each under its own name", async () => {
    const ctx = await createTestContext({ orgSlug: "ctxdocs-many" });
    const scope: Scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };

    const COUNT = 9;
    const ids: string[] = [];
    for (let i = 0; i < COUNT; i++) {
      ids.push(
        await seedRunFile(scope, {
          name: `doc-${i}.txt`,
          mime: "text/plain",
          content: `content-${i}`,
          userId: ctx.user.id,
        }),
      );
    }

    const contextFiles = ids.map((id) => fileUri(id));
    const runId = `run_${crypto.randomUUID()}`;
    const parsed = await resolveRequest(
      requestInputCaller(fakeCtx(scope, ctx.user.id)),
      { input: undefined, contextFiles },
      runId,
      INLINE,
    );

    expect(parsed.uploadedFiles).toHaveLength(COUNT);
    // Order is the INPUT order, not completion order — the announced file list
    // and the persisted URI list have to line up index for index.
    expect(parsed.uploadedFiles!.map((f) => f.name)).toEqual(
      Array.from({ length: COUNT }, (_, i) => `doc-${i}.txt`),
    );
    expect(parsed.contextFiles).toEqual(contextFiles);

    // Every file's BYTES sit under its own workspace name — the assertion a
    // mis-paired index would fail even though all the counts still matched.
    for (const file of parsed.uploadedFiles!) {
      const stream = await downloadRunFileStream(runId, file.workspaceName);
      expect(stream).not.toBeNull();
      const expected = `content-${file.name.slice("doc-".length, -".txt".length)}`;
      expect(await new Response(stream!).text()).toBe(expected);
    }

    expect(parsed.consumedFiles!.map((file) => file.id).sort()).toEqual([...ids].sort());
  });

  it("refuses a file from another space (container ACL preserved)", async () => {
    const owner = await createTestContext({ orgSlug: "ctxdocs-owner" });
    const other = await createTestContext({ orgSlug: "ctxdocs-other" });
    const foreignId = await seedRunFile(
      { orgId: owner.orgId, spaceId: owner.defaultSpaceId },
      { name: "secret.md", mime: "text/markdown", content: "classified", userId: owner.user.id },
    );

    const contextFiles = [fileUri(foreignId)];
    const runId = `run_${crypto.randomUUID()}`;
    await expect(
      resolveRequest(
        requestInputCaller(
          fakeCtx({ orgId: other.orgId, spaceId: other.defaultSpaceId }, other.user.id),
        ),
        { input: undefined, contextFiles },
        runId,
        INLINE,
      ),
    ).rejects.toMatchObject({ status: 404, param: "context_files" });

    // Nothing leaked into the requester's workspace.
    expect(await downloadRunFileStream(runId, "secret.md")).toBeNull();
  });

  it("refuses an unknown file id", async () => {
    const ctx = await createTestContext({ orgSlug: "ctxdocs-missing" });
    await expect(
      resolveRequest(
        requestInputCaller(fakeCtx({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, ctx.user.id)),
        {
          input: undefined,
          contextFiles: ["appfile://file_00000000-0000-0000-0000-000000000000"],
        },
        `run_${crypto.randomUUID()}`,
        INLINE,
      ),
    ).rejects.toMatchObject({ status: 404, param: "context_files" });
  });

  it("counts them with the files of the message and of the fields", async () => {
    const ctx = await createTestContext({ orgSlug: "ctxdocs-budget" });
    const scope: Scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const content = "0123456789";
    const seed = (name: string) =>
      seedRunFile(scope, { name, mime: "text/plain", content, userId: ctx.user.id });
    const upload = await seedUpload(ctx, { name: "field.txt", text: content });
    const attached = fileUri(await seed("message.txt"));
    const contextFiles = [fileUri(await seed("context.txt"))];
    const names = ["field.txt", "message.txt", "context.txt"];
    const schema = {
      type: "object",
      properties: { ledger: { type: "string", format: "uri", contentMediaType: "text/plain" } },
    };
    const manifest = {
      ...INLINE.agent.manifest,
      input: { schema },
      _meta: { "dev.appstrate/interaction": { message: { attachments: true } } },
    } as unknown as AgentManifest;
    const resolve = (runId: string) =>
      resolveRequest(
        requestInputCaller(fakeCtx(scope, ctx.user.id)),
        { message: { files: [attached] }, input: { ledger: upload }, contextFiles },
        runId,
        { agent: { ...INLINE.agent, manifest } },
      );

    for (const [env, code] of [
      [{ RUN_MAX_FILES: "2" }, "file_count_exceeded"],
      [{ WORKSPACE_MAX_FILES_BYTES: "29" }, "payload_too_large"],
    ] as const) {
      const runId = `run_${crypto.randomUUID()}`;
      await expect(withEnv(env, () => resolve(runId))).rejects.toMatchObject({ status: 413, code });
      for (const name of names) expect(await downloadRunFileStream(runId, name)).toBeNull();
      expect(await db.$count(uploads, isNotNull(uploads.consumedAt))).toBe(0);
    }

    const { uploadedFiles } = await withEnv(
      { RUN_MAX_FILES: "3", WORKSPACE_MAX_FILES_BYTES: "30" },
      () => resolve(`run_${crypto.randomUUID()}`),
    );
    expect(uploadedFiles!.map(({ name, origin }) => [name, origin])).toEqual([
      ["field.txt", { kind: "field", name: "ledger" }],
      ["message.txt", { kind: "message" }],
      ["context.txt", { kind: "context" }],
    ]);
  });
});
