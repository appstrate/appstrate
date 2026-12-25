// SPDX-License-Identifier: Apache-2.0

/**
 * The images and PDFs of a run's input files, as its model receives them: the run launched through
 * the route, its loop in this process, each request read as the provider gets it.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import { orgModels, transcriptEntries } from "@appstrate/db/schema";
import {
  inProcessRunTransport,
  setInProcessRunTransport,
} from "../../../src/services/run-launcher/run-transport.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { waitForRunPipelineSettled } from "../../helpers/run-connection-fixtures.ts";
import { runEnded, scriptModel } from "../../helpers/scripted-model.ts";
import {
  seedAgent,
  seedOrgModel,
  seedOrgModelProviderKey,
  seedPublishedVersion,
  seedUpload,
} from "../../helpers/seed.ts";
import {
  sentMessages,
  wireResponse,
  type WireFormat,
} from "../../../../../packages/runner-pi/test/wire-answers.ts";

const app = getTestApp();

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");

/** The same file, told from another by what follows its end. */
const marked = (file: Buffer, mark: string) => Buffer.concat([file, Buffer.from(mark)]);
const sized = (file: Buffer, bytes: number) =>
  Buffer.concat([file, Buffer.alloc(bytes - file.length, 32)]);

const ANTHROPIC = {
  format: "anthropic-messages",
  provider: "anthropic",
  model: "claude-sonnet-5-5",
} as const;
const FORMATS = [
  ANTHROPIC,
  { format: "openai-responses", provider: "openai", model: "gpt-6-sol" },
  { format: "google-generative-ai", provider: "google", model: "gemini-4-hydrogen" },
] as const satisfies ReadonlyArray<{ format: WireFormat; provider: string; model: string }>;

interface Upload {
  name: string;
  mime: string;
  content: Buffer;
}
const image = (name: string, content: Buffer = marked(PNG, name)): Upload => ({
  name,
  mime: "image/png",
  content,
});
const pdf = (name: string, content: Buffer = marked(PDF, name)): Upload => ({
  name,
  mime: "application/pdf",
  content,
});

describe("the images and PDFs of a run's input", () => {
  let ctx: TestContext;
  let agentId: string;
  let format: WireFormat;
  let transport: ReturnType<typeof inProcessRunTransport>;
  let bodies: string[];

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "nativefiles" });
    transport = inProcessRunTransport();
    agentId = `@${ctx.org.slug}/reader`;
    await seedAgent({
      id: agentId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftContent: "Describe the files.",
      draftManifest: {
        name: agentId,
        version: "1.0.0",
        type: "agent",
        timeout: 60,
        input: {
          schema: {
            type: "object",
            properties: {
              attachments: {
                type: "array",
                items: {
                  type: "string",
                  format: "uri",
                  contentMediaType: "application/octet-stream",
                },
              },
            },
          },
        },
      },
    });
    await seedPublishedVersion(agentId, "1.0.0");
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, agentId);
  });

  afterEach(async () => {
    await waitForRunPipelineSettled();
    setInProcessRunTransport(transport);
  });

  /** Runs on `used`, each request answered by `refuse` or else with a text. */
  async function serve(
    used: { format: WireFormat; provider: string; model: string },
    {
      input = ["text", "image"],
      refuse,
    }: {
      input?: (typeof orgModels.$inferInsert)["input"];
      refuse?: (body: string) => boolean;
    } = {},
  ) {
    format = used.format;
    bodies = [];
    const key = await seedOrgModelProviderKey({ orgId: ctx.orgId, providerId: used.provider });
    const row = await seedOrgModel({
      orgId: ctx.orgId,
      configId: key.configId!,
      modelId: used.model,
      contextWindow: 200_000,
      maxTokens: 8_000,
      enabled: true,
      input,
    });
    await setDefaultModel(ctx.orgId, row.id);
    scriptModel(async (body) => {
      bodies.push(body);
      return refuse?.(body)
        ? Response.json({ error: { message: "Could not process the file" } }, { status: 400 })
        : wireResponse(format, { id: String(bodies.length), text: `Answer ${bodies.length}.` });
    });
  }

  async function run(files: readonly Upload[], previous?: string): Promise<string> {
    const attachments = [];
    for (const { name, mime, content } of files) {
      attachments.push(await seedUpload(ctx, { name, mime, text: content }));
    }
    const res = await app.request(`/api/agents/${agentId}/run`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({
        input: { attachments },
        ...(previous ? { previous_response_id: previous } : {}),
      }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const row = await runEnded(id);
    expect(row.error).toBeNull();
    expect(row.status).toBe("success");
    return id;
  }

  const carries = (text: string, file: Upload) => text.includes(file.content.toString("base64"));
  /** The names of `files` whose bytes each message of the request carries, a user's or the model's. */
  const filesByMessage = (body: string, files: readonly Upload[]) =>
    sentMessages(body)
      .filter((message) => /^(user|assistant|model)$/.test(JSON.parse(message).role as string))
      .map((message) => files.filter((file) => carries(message, file)).map(({ name }) => name));
  const task = async (runId: string): Promise<string> => {
    const [row] = await db
      .select({ entry: transcriptEntries.entry })
      .from(transcriptEntries)
      .where(
        and(
          eq(transcriptEntries.orgId, ctx.orgId),
          eq(transcriptEntries.runId, runId),
          eq(transcriptEntries.kind, "message"),
        ),
      )
      .orderBy(asc(transcriptEntries.id))
      .offset(1)
      .limit(1);
    return JSON.stringify(row!.entry);
  };

  it.each(FORMATS)("reach its model with the task, which names them ($format)", async (used) => {
    await serve(used);
    const files = [image("photo.png"), pdf("scan.pdf")];
    const id = await run(files);

    expect(filesByMessage(bodies[0]!, files)).toEqual([["photo.png", "scan.pdf"]]);
    const stored = await task(id);
    for (const file of files) {
      expect(stored).toContain(`**${file.name}**`);
      expect(carries(stored, file)).toBe(false);
    }
    expect(stored).not.toContain("[Attached file");
    // The reference a PDF is swapped in by is the loop's own.
    expect(bodies[0]).not.toContain("[PDF:");
  });

  it("stay beside their own message in a continued conversation, the images alone", async () => {
    await serve(ANTHROPIC);
    const first = [image("june.png"), pdf("june.pdf")];
    const second = [image("july.png")];
    const id = await run(first);
    await run(second, id);

    expect(bodies).toHaveLength(2);
    expect(filesByMessage(bodies[1]!, [...first, ...second])).toEqual([
      ["june.png"],
      [],
      ["july.png"],
    ]);
  });

  it("send a continued conversation's images again as the same bytes", async () => {
    await serve(ANTHROPIC);
    const id = await run([image("june.png")]);
    await run([], id);
    expect(sentMessages(bodies[1]!)[0]).toBe(sentMessages(bodies[0]!)[0]!);
  });

  it("are gone from a conversation once deleted", async () => {
    await serve(ANTHROPIC);
    const file = image("june.png");
    const id = await run([file]);
    const listed = await app.request(`/api/files?runId=${id}`, { headers: authHeaders(ctx) });
    const { data } = (await listed.json()) as { data: { id: string }[] };
    const deleted = await app.request(`/api/files/${data[0]!.id}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(deleted.ok).toBe(true);
    await run([], id);
    expect(filesByMessage(bodies[1]!, [file])).toEqual([[], [], []]);
  });

  it("leave the conversation past its three newest messages", async () => {
    await serve(ANTHROPIC);
    const files = ["one.png", "two.png", "three.png", "four.png"].map((name) => image(name));
    let previous: string | undefined;
    for (const file of files) previous = await run([file], previous);
    expect(filesByMessage(bodies.at(-1)!, files).filter((_, at) => at % 2 === 0)).toEqual([
      [],
      ["two.png"],
      ["three.png"],
      ["four.png"],
    ]);
  });

  it("are not sent to a model declared without images, whose task names them", async () => {
    await serve(ANTHROPIC, { input: ["text"] });
    const files = [image("photo.png"), pdf("scan.pdf")];
    await run(files);
    expect(filesByMessage(bodies[0]!, files)).toEqual([[]]);
    expect(bodies[0]).toContain("**photo.png**");
    expect(bodies[0]).not.toContain("[Attached file");
  });

  it("are sent to a model whose modalities are not known", async () => {
    await serve(ANTHROPIC, { input: null });
    const files = [image("photo.png"), pdf("scan.pdf")];
    await run(files);
    expect(filesByMessage(bodies[0]!, files)).toEqual([["photo.png", "scan.pdf"]]);
  });

  it("are asked again without the PDF the provider refuses", async () => {
    await serve(ANTHROPIC, { refuse: (body) => body.includes('"type":"document"') });
    const files = [image("photo.png"), pdf("scan.pdf")];
    await run(files);
    expect(bodies.map((body) => filesByMessage(body, files))).toEqual([
      [["photo.png", "scan.pdf"]],
      [["photo.png"]],
    ]);
    expect(bodies[1]).toContain("[PDF withheld");
  });

  it("are asked again without the image the provider refuses, in a continued run too", async () => {
    await serve(ANTHROPIC, { refuse: (body) => body.includes('"type":"image"') });
    const files = [image("photo.png")];
    const id = await run(files);
    await run([], id);
    expect(bodies.map((body) => filesByMessage(body, files))).toEqual([
      [["photo.png"]],
      [[]],
      [["photo.png"], [], []],
      [[], [], []],
    ]);
    expect(bodies[1]).toContain("[image withheld");
  });

  it("are four of a kind at most, the others named as not shown", async () => {
    await serve(ANTHROPIC);
    const images = [1, 2, 3, 4, 5].map((n) => image(`image-${n}.png`));
    const pdfs = [1, 2, 3, 4, 5].map((n) => pdf(`doc-${n}.pdf`));
    await run([...images, ...pdfs]);
    expect(filesByMessage(bodies[0]!, [...images, ...pdfs])).toEqual([
      [...images.slice(0, 4), ...pdfs.slice(0, 4)].map(({ name }) => name),
    ]);
    expect(bodies[0]).toContain("[Attached file: image-5.png — its pixels are not part of");
    expect(bodies[0]).toContain("[Attached file: doc-5.pdf]\\nPDF omitted: at most 4 per message.");
  });

  it("are left out over the size limit, and named", async () => {
    await serve(ANTHROPIC);
    const big = [
      image("big.png", sized(PNG, 800 * 1024)),
      pdf("big.pdf", sized(PDF, 800 * 1024)),
      pdf("half.pdf", sized(PDF, 400 * 1024)),
      pdf("other-half.pdf", sized(marked(PDF, "other"), 400 * 1024)),
    ];
    await run(big);
    expect(filesByMessage(bodies[0]!, big)).toEqual([["half.pdf"]]);
    expect(bodies[0]).toContain("[Attached file: big.png — its pixels are not part of");
    expect(bodies[0]).toContain("[Attached file: big.pdf]\\nPDF content unavailable");
    expect(bodies[0]).toContain("the turn's inline file size limit was reached");
  });
});
