// SPDX-License-Identifier: Apache-2.0

/**
 * An agent's `message_field` that names no input field of its own is refused at every door that
 * writes the manifest, and writes nothing; a stored one is still read.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { zipSync } from "fflate";
import { packages, packageVersions } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import {
  authHeaders,
  createTestContext,
  createTestOrg,
  type TestContext,
} from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { etagVersion, ifMatch } from "../../helpers/etag.ts";
import { seedAgent, seedPublishedVersion } from "../../helpers/seed.ts";

const app = getTestApp();
const ID = "@fieldorg/writer";

const manifest = (message_field: string) => ({
  name: ID,
  version: "1.0.0",
  type: "agent",
  schema_version: "0.3",
  display_name: "Writer",
  author: "tester",
  input: {
    schema: {
      type: "object",
      properties: { request: { type: "string" }, urgency: { type: "boolean" } },
    },
  },
  _meta: { "dev.appstrate/interaction": { message_field } },
});
const GOOD = manifest("request");
const BAD = manifest("topic");

describe("an agent whose message field is none of its input fields", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "fieldorg" });
  });

  const send = (method: string, path: string, body?: unknown, headers = {}) =>
    app.request(path, {
      method,
      headers: authHeaders(ctx, { "Content-Type": "application/json", ...headers }),
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  const create = (m: unknown) =>
    send("POST", "/api/packages/agents", { manifest: m, content: "Write." });
  const upload = (path: string, name: string, m: unknown) => {
    const encode = (text: string) => new TextEncoder().encode(text);
    const archive = zipSync({
      "manifest.json": encode(JSON.stringify(m)),
      "prompt.md": encode("Write."),
    });
    const body = new FormData();
    body.append("file", new File([new Uint8Array(archive)], name));
    return app.request(path, { method: "POST", headers: authHeaders(ctx), body });
  };

  async function expectRefused(res: Response) {
    const body = (await res.json()) as { errors?: { field: string; message: string }[] };
    expect(res.status, JSON.stringify(body)).toBe(400);
    const [error] = body.errors ?? [];
    expect(error).toMatchObject({ code: "invalid_manifest" });
    expect(error!.field).toEndWith("_meta.dev.appstrate/interaction.message_field");
    expect(error!.message).toContain('"topic" is none. Its input fields: `request`, `urgency`.');
  }

  const draftField = async () => {
    const [row] = await db
      .select({ manifest: packages.draftManifest })
      .from(packages)
      .where(eq(packages.id, ID));
    return (row?.manifest as typeof GOOD | undefined)?._meta["dev.appstrate/interaction"]
      .message_field;
  };

  /** Stored before the rule: the doors refuse it now. */
  const seedBadDraft = () =>
    seedAgent({
      id: ID,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      draftManifest: BAD,
      draftContent: "Write.",
    });

  it("is not created, nor imported from an archive", async () => {
    await expectRefused(await create(BAD));
    for (const door of ["import", "import-bundle"]) {
      await expectRefused(await upload(`/api/packages/${door}`, "writer.afps", BAD));
    }
    expect(await db.select().from(packages).where(eq(packages.id, ID))).toEqual([]);
    expect((await create(GOOD)).status).toBe(201);
  });

  it("is not saved over the draft", async () => {
    const created = await create(GOOD);
    const etag = ifMatch(etagVersion(created));
    await expectRefused(
      await send("PATCH", `/api/packages/agents/${ID}`, { manifest: BAD, content: "Write." }, etag),
    );
    // The field is removed while still named.
    const { urgency } = GOOD.input.schema.properties;
    const input = { schema: { type: "object", properties: { urgency } } };
    const removed = await send(
      "PATCH",
      `/api/packages/agents/${ID}`,
      { manifest: { ...GOOD, input }, content: "Write." },
      etag,
    );
    expect(removed.status).toBe(400);
    expect(await draftField()).toBe("request");
  });

  it("is not published from a stored draft, which is still read", async () => {
    await seedBadDraft();
    const detail = await send("GET", `/api/packages/agents/${ID}`);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ message_field: null });
    await expectRefused(
      await send("POST", `/api/packages/agents/${ID}/versions`, { version: "1.0.0" }),
    );
    expect(await db.select().from(packageVersions)).toEqual([]);
  });

  it("is not restored from a published version", async () => {
    expect((await create(GOOD)).status).toBe(201);
    await seedPublishedVersion(ID, "2.0.0", { manifest: { ...BAD, version: "2.0.0" } });
    await expectRefused(await send("POST", `/api/packages/agents/${ID}/versions/2.0.0/restore`));
    expect(await draftField()).toBe("request");
  });

  it("is not forked into another organization", async () => {
    await seedBadDraft();
    await seedPublishedVersion(ID, "1.0.0");
    const { org, defaultSpaceId } = await createTestOrg(ctx.user.id, { slug: "forkorg" });
    const there = { "X-Org-Id": org.id, "X-Space-Id": defaultSpaceId };
    const fork = await send("POST", `/api/packages/${ID}/fork`, {}, there);
    await expectRefused(fork);
    expect(await db.select().from(packages).where(eq(packages.orgId, org.id))).toEqual([]);
  });
});
