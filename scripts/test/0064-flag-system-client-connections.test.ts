// SPDX-License-Identifier: Apache-2.0

/** Script `0064` against the test database: connections pinned to a platform client id are flagged. */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { integrationConnections } from "@appstrate/db/schema";
import { runFlagSystemClientConnections } from "../migration/0064-flag-system-client-connections.ts";
import {
  assertNoPendingDataScripts,
  PENDING_DATA_SCRIPTS,
} from "../../apps/api/src/lib/boot-guards/pending-data-scripts.ts";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";
import { createTestContext, type TestContext } from "../../apps/api/test/helpers/auth.ts";
import {
  seedConnectionTestIntegration,
  seedIntegrationConnection,
} from "../../apps/api/test/helpers/run-connection-fixtures.ts";

const ENTRY = PENDING_DATA_SCRIPTS.find((e) => e.after === "0122")!;
const INTEGRATION = "@mig0064/service";
const lines: string[] = [];
const run = (apply: boolean) =>
  runFlagSystemClientConnections({ apply, out: (line) => lines.push(line) });
const pending = async () => {
  const err = await assertNoPendingDataScripts(null, [ENTRY]).then(
    () => null,
    (e: Error) => e,
  );
  return err === null ? 0 : Number(/: (\d+) pending/.exec(err.message)![1]);
};
const rowOf = async (id: string) =>
  (await db.select().from(integrationConnections).where(eq(integrationConnections.id, id)))[0]!;

describe("0064 — connections pinned to a platform client id are flagged", () => {
  let ctx: TestContext;
  let system: string;
  let systemAlreadyFlagged: string;
  let row: string;
  let document: string;
  let apiKey: string;

  const seed = async (clientRef: string | null, needsReconnection = false) => {
    const id = await seedIntegrationConnection(ctx, INTEGRATION);
    await db
      .update(integrationConnections)
      .set({ clientRef, needsReconnection })
      .where(eq(integrationConnections.id, id));
    return id;
  };

  beforeEach(async () => {
    await truncateAll();
    lines.length = 0;
    ctx = await createTestContext({ orgSlug: "mig0064" });
    await seedConnectionTestIntegration(ctx, INTEGRATION);
    system = await seed("default");
    systemAlreadyFlagged = await seed("google.shared", true);
    row = await seed(crypto.randomUUID());
    document = await seed("https://app.example.com/oauth/client-metadata/abc.json");
    apiKey = await seed(null);
  });

  it("a dry run writes nothing", async () => {
    expect(await pending()).toBe(1);
    const dry = await run(false);
    expect(lines.at(-1)).toContain("DRY RUN");
    expect(dry.flagged).toEqual([{ id: system, integrationId: INTEGRATION, clientRef: "default" }]);
    expect((await rowOf(system)).needsReconnection).toBe(false);
    expect(await pending()).toBe(1);
  });

  it("--apply flags the platform-pinned connection and no other", async () => {
    const before = await rowOf(system);
    await run(true);
    expect(lines.at(-1)).toBe("0064: APPLIED — committed.");
    const after = await rowOf(system);
    expect(after.needsReconnection).toBe(true);
    expect(after.needsReconnectionCause).toBe("unrefreshable");
    expect(after.needsReconnectionAt).not.toBeNull();
    expect(after.clientRef).toBe("default");
    expect(after.credentialsEncrypted).toBe(before.credentialsEncrypted);
    expect(after.updatedAt).toEqual(before.updatedAt);
    // Already flagged: its recorded cause (none) is not overwritten.
    expect((await rowOf(systemAlreadyFlagged)).needsReconnectionCause).toBeNull();
    for (const id of [row, document, apiKey]) {
      expect((await rowOf(id)).needsReconnection).toBe(false);
    }
    expect(await pending()).toBe(0);
  });

  it("a second --apply writes nothing", async () => {
    await run(true);
    const again = await run(true);
    expect(again.flagged).toEqual([]);
    expect(await pending()).toBe(0);
  });
});
