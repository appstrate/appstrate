// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0066` (`.sql`) against seeded notifications: an `integration_tools_review` payload's
 * `display_name` becomes `integration_name`, a second run changes nothing, other notices are left
 * alone.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db, getPGliteClient, reservePgConnection } from "@appstrate/db/client";
import { notifications, type NotificationPayloads } from "@appstrate/db/schema";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";
import { createTestContext, type TestContext } from "../../apps/api/test/helpers/auth.ts";

const SCRIPT = new URL(
  "../migration/0066-integration-tools-review-notice-name.sql",
  import.meta.url,
).pathname;

/** Run a multi-statement `BEGIN … COMMIT` script through the raw driver. */
async function execScript(source: string): Promise<void> {
  const pglite = getPGliteClient();
  if (pglite) {
    await pglite.exec(source);
    return;
  }
  const conn = await reservePgConnection();
  if (!conn) throw new Error("no raw database connection available");
  try {
    await conn.sql.unsafe(source);
  } finally {
    conn.release();
  }
}

describe("0066 — tool-review notices name their integration", () => {
  let ctx: TestContext;

  const seed = async (
    type: "integration_tools_review" | "connection_scopes_requested",
    payload: object,
  ) => {
    const [row] = await db
      .insert(notifications)
      .values({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        recipientType: "user",
        recipientId: ctx.user.id,
        type,
        payload: payload as NotificationPayloads[typeof type],
      })
      .returning({ id: notifications.id });
    return row!.id;
  };
  const payloadOf = async (id: string): Promise<unknown> =>
    (await db.select().from(notifications).where(eq(notifications.id, id)))[0]!.payload;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "mig0066" });
  });

  it("renames display_name, is idempotent, and leaves other notices untouched", async () => {
    const stale = await seed("integration_tools_review", {
      packageId: "@a/b",
      display_name: "Service",
    });
    const current = await seed("integration_tools_review", {
      packageId: "@a/c",
      integration_name: "Other",
    });
    const both = await seed("integration_tools_review", {
      packageId: "@a/e",
      display_name: "Wins",
      integration_name: "Loses",
    });
    const unrelated = await seed("connection_scopes_requested", {
      packageId: "@a/d",
      display_name: "Keep",
    });
    const source = await Bun.file(SCRIPT).text();

    await execScript(source);
    expect(await payloadOf(stale)).toEqual({ packageId: "@a/b", integration_name: "Service" });
    expect(await payloadOf(current)).toEqual({ packageId: "@a/c", integration_name: "Other" });
    expect(await payloadOf(both)).toEqual({ packageId: "@a/e", integration_name: "Wins" });
    expect(await payloadOf(unrelated)).toEqual({ packageId: "@a/d", display_name: "Keep" });

    await execScript(source);
    expect(await payloadOf(stale)).toEqual({ packageId: "@a/b", integration_name: "Service" });
    expect(await payloadOf(current)).toEqual({ packageId: "@a/c", integration_name: "Other" });
    expect(await payloadOf(unrelated)).toEqual({ packageId: "@a/d", display_name: "Keep" });
  });
});
