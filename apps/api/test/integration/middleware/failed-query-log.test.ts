// SPDX-License-Identifier: Apache-2.0

/** A write the database refuses, through the real error handler and the real logger. */

import { describe, it, expect } from "bun:test";
import { Hono } from "hono";
import { createLogger } from "@appstrate/core/logger";
import { db } from "@appstrate/db/client";
import { transcriptEntries } from "@appstrate/db/schema";
import { errorHandler } from "../../../src/middleware/error-handler.ts";
import { requestId } from "../../../src/middleware/request-id.ts";
import type { AppEnv } from "../../../src/types/index.ts";

const TEXT = 'the "words" of a person,\nover two lines';

describe("a request whose write fails", () => {
  it("logs the request, the cause and the stack, and no parameter of the query", async () => {
    const lines: string[] = [];
    const log = createLogger("debug", { write: (line) => void lines.push(line) });
    const app = new Hono<AppEnv>();
    app.onError((err, c) => errorHandler(err, c, log));
    app.use("*", requestId());
    app.post("/entries", async (c) => {
      // No such organization: the foreign key refuses the row.
      await db.insert(transcriptEntries).values({
        orgId: crypto.randomUUID(),
        runId: "run_none",
        turnId: "run_none",
        kind: "message",
        entry: { kind: "message", role: "user", parts: [{ type: "text", text: TEXT }] } as never,
      });
      return c.body(null, 204);
    });

    const res = await app.request("/entries", { method: "POST" });

    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ detail: "An internal error occurred" });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("of a person");
    const line = JSON.parse(lines[0]!) as Record<string, string>;
    expect(line.requestId).toBe(res.headers.get("Request-Id")!);
    expect(line.error).toContain('insert into "transcript_entries"');
    expect(line.error).toContain("violates foreign key constraint");
    expect(line.stack).toMatch(/\n\s+at /);
  });
});
