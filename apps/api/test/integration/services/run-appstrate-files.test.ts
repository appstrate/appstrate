// SPDX-License-Identifier: Apache-2.0

/**
 * The files a run reads through Appstrate's own `read`, as its model receives them and as its
 * transcript keeps them: the loop runs in this process, each request read as the provider gets it.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { runs, transcriptEntries } from "@appstrate/db/schema";
import { createFileFromStream } from "../../../src/services/files.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import {
  inProcessRunTransport,
  setInProcessRunTransport,
} from "../../../src/services/run-launcher/run-transport.ts";
import { seedActingAgent } from "../../helpers/acting-agent.ts";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import { waitForRunPipelineSettled } from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { runEnded, scriptModel } from "../../helpers/scripted-model.ts";
import { seedOrgModel, seedOrgModelProviderKey } from "../../helpers/seed.ts";
import { wireResponse } from "../../../../../packages/runner-pi/test/wire-answers.ts";

const app = getTestApp();
await registerTestPlatformApp();

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");

describe("the files a run reads in Appstrate", () => {
  let ctx: TestContext;
  let personal: string;
  let agentId: string;
  let restoreSystemPackages: () => void;
  let transport: ReturnType<typeof inProcessRunTransport>;
  let bodies: string[];

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "acting" });
    personal = (await ensurePersonalSpaceFor(ctx.orgId, ctx.user.id)).id;
    transport = inProcessRunTransport();
    agentId = await seedActingAgent({
      id: "@acting/alice",
      orgId: ctx.orgId,
      homeSpaceId: personal,
      createdBy: ctx.user.id,
    });
  });

  afterEach(async () => {
    await waitForRunPipelineSettled();
    setInProcessRunTransport(transport);
    restoreSystemPackages();
  });

  /** A file another run of the person published in their team's space. */
  async function publish(name: string, mime: string, content: Uint8Array): Promise<string> {
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const runId = `run_${crypto.randomUUID()}`;
    await db.insert(runs).values({ id: runId, ...scope, status: "success", userId: ctx.user.id });
    const by = { userId: ctx.user.id, endUserId: null };
    const { row } = await createFileFromStream(scope, runId, by, null, {
      name,
      mime,
      body: new Blob([content]).stream(),
    });
    return `appfile://${row.id}`;
  }

  /** The run's first turn reads `uris`, each in a call of its own; every other one is a text. */
  async function serve(uris: string[], input: ("text" | "image")[] = ["text", "image"]) {
    bodies = [];
    const key = await seedOrgModelProviderKey({ orgId: ctx.orgId, providerId: "anthropic" });
    const model = await seedOrgModel({
      orgId: ctx.orgId,
      configId: key.configId!,
      modelId: "claude-sonnet-5-5",
      contextWindow: 200_000,
      maxTokens: 8_000,
      enabled: true,
      input,
    });
    await setDefaultModel(ctx.orgId, model.id);
    scriptModel(async (body) => {
      bodies.push(body);
      const { tools } = JSON.parse(body) as { tools: { name: string }[] };
      const read = tools.find(({ name }) => name.endsWith("__read"))!.name;
      return wireResponse("anthropic-messages", {
        id: String(bodies.length),
        ...(bodies.length === 1
          ? { calls: uris.map((uri, at) => ({ id: `r${at}`, name: read, arguments: { uri } })) }
          : { text: "Lu." }),
      });
    });
  }

  async function launch(body: Record<string, unknown> = {}): Promise<string> {
    const res = await app.request(`/api/agents/${agentId}/run`, {
      method: "POST",
      headers: {
        ...authHeaders({ ...ctx, defaultSpaceId: personal }),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const { id } = (await res.json()) as { id: string };
    expect(await runEnded(id)).toMatchObject({ status: "success", error: null });
    return id;
  }

  const transcript = async (runId: string) =>
    JSON.stringify(
      await db
        .select({ entry: transcriptEntries.entry })
        .from(transcriptEntries)
        .where(eq(transcriptEntries.runId, runId))
        .orderBy(asc(transcriptEntries.id)),
    );

  it("a PDF and an image reach its model, a pointer standing for them afterwards", async () => {
    await serve([
      await publish("scan.pdf", "application/pdf", PDF),
      await publish("photo.png", "image/png", PNG),
    ]);
    const id = await launch();
    const [pdf, png] = [PDF.toString("base64"), PNG.toString("base64")];
    expect(bodies[1]).toContain(pdf);
    expect(bodies[1]).toContain(png);
    expect(bodies[1]).not.toContain("[PDF:");

    await launch({ previous_response_id: id });
    for (const kept of [await transcript(id), bodies.at(-1)!]) {
      expect(kept).not.toContain(pdf);
      expect(kept).not.toContain(png);
      expect(kept).toContain(`[file application/pdf, ${PDF.byteLength} bytes, read for this turn]`);
      expect(kept).toContain(`[image image/png, ${PNG.byteLength} bytes, read for this turn]`);
    }
  });

  it("are named to a model that reads none, and a text is shown up to the inline budget", async () => {
    const long = `${"ligne\n".repeat(20_000)}FIN`;
    await serve(
      [
        await publish("scan.pdf", "application/pdf", PDF),
        await publish("note.txt", "text/plain", Buffer.from("Bonjour")),
        await publish("long.txt", "text/plain", Buffer.from(long)),
        "appfile://file_unknown",
      ],
      ["text"],
    );
    const kept = await transcript(await launch());
    expect(kept.match(/"is_error":true/g)).toHaveLength(1);
    expect(bodies[1]).not.toContain(PDF.toString("base64"));
    expect(bodies[1]).toContain("Say so rather than guess its content.");
    expect(bodies[1]).toContain("Bonjour");
    expect(bodies[1]).not.toContain("FIN");
    expect(bodies[1]).toContain("Read it with read_resource");
  });
});
