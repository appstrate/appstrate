// SPDX-License-Identifier: Apache-2.0

/**
 * `connection_calls` holds the principal kinds `Actor` admits: `actor_type` is
 * `user` or `end_user`, `owner_type` the same or NULL (the connection was gone
 * at call time); a row without a connection (an unauthenticated integration) has
 * no owner either. A row names a run or a chat conversation, never both. Only a
 * `tools/call` carries a tool and its error, only a run's row a tool call id.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { db } from "@appstrate/db/client";
import { connectionCalls } from "@appstrate/db/schema";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";

async function refusal(promise: Promise<unknown>): Promise<string> {
  const caught = await promise.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(caught, "the statement was expected to be refused by the database").toBeDefined();
  const cause = (caught as { cause?: { message?: string } }).cause;
  return String(cause?.message ?? caught);
}

describe("connection_calls — principal kinds", () => {
  let ctx: TestContext;
  const call = (fields: {
    actorType?: string;
    ownerType?: string | null;
    connectionId?: string | null;
    runId?: string | null;
    chatSessionId?: string | null;
    mcpMethod?: string;
    toolName?: string;
    toolError?: boolean;
    toolCallId?: string;
  }) =>
    db.insert(connectionCalls).values({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      connectionId: fields.connectionId === undefined ? crypto.randomUUID() : fields.connectionId,
      integrationId: "@test/integration",
      ownerType: fields.ownerType === undefined ? "user" : fields.ownerType,
      ownerId: fields.ownerType === null ? null : ctx.user.id,
      actorType: fields.actorType ?? "user",
      actorId: ctx.user.id,
      authMethod: "session",
      runId: fields.runId ?? null,
      chatSessionId: fields.chatSessionId ?? null,
      method: "GET",
      host: "api.example.com",
      outcome: "200",
      durationMs: 12,
      mcpMethod: fields.mcpMethod,
      toolName: fields.toolName,
      toolError: fields.toolError,
      toolCallId: fields.toolCallId,
      requestId: "req_test",
    });

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "callkinds" });
  });

  it("accepts both principal kinds, and no owner once the connection is gone", async () => {
    await call({ actorType: "user", ownerType: "user" });
    await call({ actorType: "end_user", ownerType: "end_user" });
    await call({ ownerType: null });
  });

  it("refuses an actor_type outside user / end_user", async () => {
    expect(await refusal(call({ actorType: "api_key" }))).toContain(
      "connection_calls_actor_type_valid",
    );
  });

  it("accepts a row without a connection and without an owner", async () => {
    await call({ connectionId: null, ownerType: null });
  });

  it("refuses a row without a connection that names an owner", async () => {
    expect(await refusal(call({ connectionId: null, ownerType: "user" }))).toContain(
      "connection_calls_no_connection_no_owner",
    );
  });

  it("refuses an owner_type outside user / end_user", async () => {
    expect(await refusal(call({ ownerType: "org" }))).toContain(
      "connection_calls_owner_type_valid",
    );
  });

  it("accepts a row naming a run or a chat conversation", async () => {
    await call({ runId: "run_1" });
    await call({ chatSessionId: "chat_1" });
  });

  it("refuses a row naming both a run and a chat conversation", async () => {
    expect(await refusal(call({ runId: "run_1", chatSessionId: "chat_1" }))).toContain(
      "connection_calls_one_context",
    );
  });

  it("accepts a tool call id on a run's row only", async () => {
    await call({ runId: "run_1", toolCallId: "toolu_1" });
    for (const context of [{}, { chatSessionId: "chat_1" }]) {
      expect(await refusal(call({ ...context, toolCallId: "toolu_1" }))).toContain(
        "connection_calls_tool_call_in_run",
      );
    }
  });

  it("accepts a tool and its error on a tools/call, either left NULL", async () => {
    await call({ mcpMethod: "tools/call", toolName: "search", toolError: true });
    await call({ mcpMethod: "tools/call", toolName: "search" });
    await call({ mcpMethod: "tools/call", toolError: false });
    await call({ mcpMethod: "tools/list" });
  });

  it("refuses a tool or its error on any other row, a plain HTTP call included", async () => {
    for (const mcpMethod of [undefined, "tools/list"]) {
      for (const fields of [{ toolName: "search" }, { toolError: false }]) {
        expect(await refusal(call({ mcpMethod, ...fields }))).toContain(
          "connection_calls_tool_on_tools_call",
        );
      }
    }
  });
});
