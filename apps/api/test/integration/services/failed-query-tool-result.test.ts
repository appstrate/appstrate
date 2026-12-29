// SPDX-License-Identifier: Apache-2.0

/** What the model reads of a tool whose query fails: why it failed, never what it was writing. */

import { describe, it, expect, beforeEach } from "bun:test";
import { db } from "@appstrate/db/client";
import { runs, transcriptEntries } from "@appstrate/db/schema";
import { buildPackageFileTools } from "../../../src/modules/mcp/package-file-tools.ts";
import { runFilePublisher } from "../../../src/services/run-loop/run-file-publisher.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { truncateAll } from "../../helpers/db.ts";

const TEXT = "the words of a person";
const REFUSED = /violates foreign key constraint/;

describe("a tool whose query fails", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "failedquery" });
  });

  it("publish_file: names the cause", async () => {
    await db.insert(runs).values({
      id: "run_publishing",
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: "running",
      runOrigin: "platform",
      startedAt: new Date(),
    });
    // No such space: the foreign key refuses the file's row.
    const { uploader } = runFilePublisher(
      { id: "run_publishing", orgId: ctx.orgId, spaceId: "spc_none" },
      new AbortController().signal,
      null,
    );
    const thrown = await uploader.content("body", `${TEXT}.txt`).then(
      () => null,
      (err: unknown) => err as Error,
    );
    expect(thrown!.message).toMatch(REFUSED);
    expect(thrown!.message).not.toContain(TEXT);
  });

  it("the package file tools: name the cause", async () => {
    const tools = buildPackageFileTools(
      {
        permissions: new Set(),
        actor: { type: "user", id: ctx.user.id },
        scope: { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        fileAccess: async () => {
          await db.insert(transcriptEntries).values({
            orgId: crypto.randomUUID(),
            runId: "run_none",
            turnId: "run_none",
            kind: "message",
            entry: {
              kind: "message",
              role: "user",
              parts: [{ type: "text", text: TEXT }],
            } as never,
          });
          throw new Error("the row was stored");
        },
        authorizeBundle: async () => {},
        placeRootAs: async () => null,
        recordAudit: async () => {},
      },
      { validatesPackages: true, importsPackages: true, composes: false },
    );
    for (const tool of tools) {
      const result = await tool.handler(
        { file_uri: "appfile://file_00000000-0000-4000-8000-000000000000" },
        {} as never,
      );
      const said = JSON.stringify(result);
      expect(result.isError).toBe(true);
      expect(said).toMatch(REFUSED);
      expect(said).not.toContain(TEXT);
    }
    expect(tools).toHaveLength(2);
  });
});
