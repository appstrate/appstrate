// SPDX-License-Identifier: Apache-2.0

/**
 * The run MCP server (`services/run-tools-mcp.ts`): what each `@appstrate/platform`
 * tool does, and its mount `POST /api/runs/{id}/mcp` (the run's sink signature,
 * remote runs only).
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { encrypt } from "@appstrate/connect";
import { APPSTRATE_TOOL_NAMES } from "@appstrate/core/integration";
import { createMcpHttpClient } from "@appstrate/mcp-transport";
import { sign } from "@appstrate/afps-runtime/events";
import {
  chatSessions,
  endUsers,
  notifications,
  organizationMembers,
  packagePersistence,
  packages,
  profiles,
  runs,
  schedules,
  user,
} from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { RUNNER_PROTOCOL_HEADERS } from "../../helpers/runner-protocol.ts";
import { truncateAll } from "../../helpers/db.ts";
import { runTranscript, runTranscriptRows } from "../../helpers/transcript.ts";
import { createTestContext, memberContext, type TestContext } from "../../helpers/auth.ts";
import { MCP_ACCEPT, type JsonRpcEnvelope } from "../../helpers/mcp.ts";
import {
  bearerApiKeyAuth,
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import { apiIntegrationManifest } from "../../helpers/integration-manifests.ts";
import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";
import {
  seedAgent,
  seedApiKey,
  seedEndUser,
  seedRun,
  seedSchedule,
  seedSpace,
  seedSpacePackage,
} from "../../helpers/seed.ts";
import {
  addMemory,
  listPinnedSlots,
  MAX_PINNED_PER_SCOPE,
} from "../../../src/services/state/package-persistence.ts";
import { signRunToken } from "../../../src/lib/run-token.ts";
import { errorHandler } from "../../../src/middleware/error-handler.ts";
import { createRunsEventsRouter } from "../../../src/routes/runs-events.ts";
import type { AppEnv } from "../../../src/types/index.ts";
import { verifyRunToken } from "../../../src/lib/verify-run-token.ts";
import { getRunSinkContext } from "../../../src/services/run-event-ingestion.ts";
import { serveRunMcp } from "../../../src/services/run-tools-mcp.ts";

const app = getTestApp();

/** The remote mount with a budget of 2 requests a minute, so a test reaches 429 on its third call. */
function limitedApp(): Hono<AppEnv> {
  const limited = new Hono<AppEnv>();
  limited.onError(errorHandler);
  limited.route("/api", createRunsEventsRouter(2));
  return limited;
}

/**
 * The run MCP server behind a run token, for the tests of what each tool does with a platform
 * run: the server is the remote mount's (`serveRunMcp`), the run named by its token. Neither door
 * is under test through it: the remote mount has its own describe below.
 */
const TOOLS_PATH = "/run-mcp";
const toolsApp = new Hono<AppEnv>();
toolsApp.onError(errorHandler);
toolsApp.post(TOOLS_PATH, async (c) => {
  const { runId } = await verifyRunToken(c);
  return serveRunMcp(c, (await getRunSinkContext(runId))!);
});

interface ToolResult {
  structuredContent?: Record<string, unknown>;
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

/** Headers for one request, given the exact body it carries. */
type HeadersFor = Record<string, string> | ((body: string) => Record<string, string>);

async function rpc(
  path: string,
  headers: HeadersFor,
  method: string,
  params: Record<string, unknown> = {},
  target: Hono<AppEnv> = path === TOOLS_PATH ? toolsApp : app,
): Promise<{ status: number; envelope: JsonRpcEnvelope & { code?: string } }> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const res = await target.request(path, {
    method: "POST",
    headers: {
      ...(typeof headers === "function" ? headers(body) : headers),
      "content-type": "application/json",
      Accept: MCP_ACCEPT,
    },
    body,
  });
  const text = await res.text();
  // A problem+json refusal from the route parses too: its `code` lands on `envelope`.
  let envelope: JsonRpcEnvelope & { code?: string } = {};
  try {
    envelope = text ? (JSON.parse(text) as typeof envelope) : {};
  } catch {
    // Not JSON.
  }
  return { status: res.status, envelope };
}

async function callTool(
  path: string,
  headers: HeadersFor,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const { status, envelope } = await rpc(path, headers, "tools/call", { name, arguments: args });
  expect(status).toBe(200);
  expect(envelope.error).toBeUndefined();
  return envelope.result as unknown as ToolResult;
}

describe("run MCP server", () => {
  let ctx: TestContext;
  const pkgId = "@runtoolsorg/agent";

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "runtoolsorg", orgName: "Run Tools" });
    await seedAgent({ id: pkgId, orgId: ctx.orgId, createdBy: ctx.user.id });
  });

  const path = TOOLS_PATH;
  const bearer = (runId: string) => ({ Authorization: `Bearer ${signRunToken(runId)}` });

  function seedRunningRun(overrides: Partial<Parameters<typeof seedRun>[0]> = {}) {
    return seedRun({
      packageId: pkgId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      status: "running",
      ...overrides,
    });
  }

  describe("the platform tools", () => {
    // The shipped manifest is the catalog an author selects from; the server is what a run
    // gets. Neither may name a tool the other does not.
    it("lists exactly the tools the shipped `@appstrate/platform` manifest declares", async () => {
      const manifest = (await Bun.file(
        new URL(
          "../../../../../scripts/system-packages/integration-platform-1.4.0/manifest.json",
          import.meta.url,
        ).pathname,
      ).json()) as { tools_policy: Record<string, unknown>; default_tools: string[] };
      const run = await seedRunningRun();
      const { envelope } = await rpc(path, bearer(run.id), "tools/list");
      const names = (envelope.result!.tools as Array<{ name: string }>).map((t) => t.name);
      const outputs = (envelope.result!.tools as Array<{ name: string; outputSchema?: unknown }>)
        .filter((tool) => tool.outputSchema)
        .map((tool) => tool.name);
      expect(outputs).toEqual(["recall_memory", "run_history", "run_context"]);
      expect(names).toEqual([
        "log",
        "note",
        "edit_note",
        "pin",
        "recall_memory",
        "run_history",
        "run_context",
        "notify",
      ]);
      // `start_run` and `cancel_run` drive child runs, which only a loop the platform hosts has;
      // it alone gives the tools that act in Appstrate too. `propose_settings` is an assistant's,
      // `ask_user` a chat message's.
      expect(Object.keys(manifest.tools_policy).sort()).toEqual(
        [
          ...names,
          "start_run",
          "cancel_run",
          "propose_settings",
          "ask_user",
          ...APPSTRATE_TOOL_NAMES,
        ].sort(),
      );
      // `notify` reaches people and `run_context` returns personal data: an agent receives them by
      // selecting them, never by default.
      expect(manifest.default_tools).toEqual([
        "log",
        "note",
        "edit_note",
        "pin",
        "recall_memory",
        "run_history",
      ]);
    });

    it("gives each tool a display title, the name the run journal shows", async () => {
      const run = await seedRunningRun();
      const { envelope } = await rpc(path, bearer(run.id), "tools/list");
      const tools = envelope.result!.tools as Array<{ name: string; title?: string }>;
      for (const tool of tools) {
        expect(typeof tool.title).toBe("string");
        expect(tool.title).not.toBe(tool.name);
      }
    });

    it("`log` appends a `log` step at call time", async () => {
      const run = await seedRunningRun();
      const result = await callTool(path, bearer(run.id), "log", {
        level: "warn",
        message: "halfway there",
      });
      expect(result.isError).toBeUndefined();
      const rows = await runTranscriptRows(run.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        orgId: ctx.orgId,
        turnId: run.id,
        kind: "step",
        entry: { kind: "step", type: "log", level: "warn", data: { message: "halfway there" } },
      });
    });

    it("refuses arguments outside the input schema as a tool error", async () => {
      const run = await seedRunningRun();
      for (const [tool, args] of [
        ["log", { level: "loud", message: "x" }],
        ["log", { level: "info", message: "x".repeat(2001) }],
        ["note", { content: "x".repeat(2001) }],
        ["run_history", { limit: 51 }],
        ["recall_memory", { limit: 101 }],
        ["recall_memory", { q: "x".repeat(2001) }],
      ] as const) {
        const result = await callTool(path, bearer(run.id), tool, args);
        expect(result.isError).toBe(true);
        expect(result.content[0]!.text).toContain(`${tool}: invalid arguments`);
      }
      expect(await runTranscript(run.id)).toHaveLength(0);
      expect(
        await db.select().from(packagePersistence).where(eq(packagePersistence.runId, run.id)),
      ).toHaveLength(0);
    });

    it("`note` and `pin` write at call time, in the run's org, space and actor", async () => {
      const run = await seedRunningRun();
      await callTool(path, bearer(run.id), "note", { content: "API paginates at 100" });
      await callTool(path, bearer(run.id), "note", { content: "team fact", scope: "shared" });
      await callTool(path, bearer(run.id), "pin", { key: "persona", content: { tone: "dry" } });

      const rows = await db
        .select()
        .from(packagePersistence)
        .where(eq(packagePersistence.packageId, pkgId));
      const byContent = (content: unknown) =>
        rows.find((r) => JSON.stringify(r.content) === JSON.stringify(content));
      for (const row of rows) {
        expect(row).toMatchObject({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
      }
      expect(byContent("API paginates at 100")).toMatchObject({
        key: null,
        pinned: false,
        actorType: "user",
        actorId: ctx.user.id,
        runId: run.id,
      });
      expect(byContent("team fact")).toMatchObject({ actorType: "shared", actorId: null });
      expect(byContent({ tone: "dry" })).toMatchObject({ key: "persona", pinned: true });
      expect(rows).toHaveLength(3);
    });

    it("`log`, `note`, `pin` and `notify` write in the run's space, not the agent's home", async () => {
      const space = await seedSpace({ orgId: ctx.orgId });
      await seedSpacePackage(space.id, pkgId);
      const home = await seedRunningRun({ status: "success", checkpoint: { home: true } });
      await addMemory(
        pkgId,
        ctx.defaultSpaceId,
        ctx.orgId,
        { type: "user", id: ctx.user.id },
        "home memory",
        home.id,
      );
      const run = await seedRunningRun({ spaceId: space.id });
      for (const [tool, args] of [
        ["log", { level: "info", message: "elsewhere" }],
        ["note", { content: "fact" }],
        ["pin", { key: "persona", content: "dry" }],
        ["notify", { title: "t", message: "m" }],
      ] as const) {
        expect((await callTool(path, bearer(run.id), tool, args)).isError).toBeUndefined();
      }
      const memories = await db
        .select()
        .from(packagePersistence)
        .where(eq(packagePersistence.runId, run.id));
      expect(memories.map((r) => r.spaceId)).toEqual([space.id, space.id]);
      const sent = await db.select().from(notifications).where(eq(notifications.runId, run.id));
      expect(sent.map((r) => r.spaceId)).toEqual([space.id]);
      // A transcript entry has no space column: it belongs to the run, which lives in that space.
      expect(await runTranscript(run.id)).toHaveLength(1);

      const history = await callTool(path, bearer(run.id), "run_history", {
        fields: ["checkpoint"],
      });
      expect((JSON.parse(history.content[0]!.text) as { data: unknown[] }).data).toEqual([]);
      const recalled = await callTool(path, bearer(run.id), "recall_memory", {});
      const memoriesRead = JSON.parse(recalled.content[0]!.text) as {
        memories: Array<{ content: string }>;
      };
      expect(recalled.structuredContent).toEqual(memoriesRead);
      expect(history.structuredContent).toEqual(JSON.parse(history.content[0]!.text));
      expect(memoriesRead.memories.map((m) => m.content)).toEqual(["fact"]);
    });

    it('`pin("checkpoint")` is read back by the next run\'s `run_history`', async () => {
      const first = await seedRunningRun();
      await callTool(path, bearer(first.id), "pin", { key: "checkpoint", content: { cursor: 42 } });
      const [snapshot] = await db
        .select({ checkpoint: runs.checkpoint })
        .from(runs)
        .where(eq(runs.id, first.id));
      expect(snapshot!.checkpoint).toEqual({ cursor: 42 });
      await db.update(runs).set({ status: "success" }).where(eq(runs.id, first.id));

      const second = await seedRunningRun();
      const result = await callTool(path, bearer(second.id), "run_history", {
        fields: ["checkpoint"],
      });
      const body = JSON.parse(result.content[0]!.text) as {
        data: Array<{ id: string; checkpoint: unknown }>;
      };
      expect(body.data).toHaveLength(1);
      expect(body.data[0]).toMatchObject({ id: first.id, checkpoint: { cursor: 42 } });
    });

    it("`run_history` never returns another actor's run", async () => {
      const eu = await seedEndUser({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        externalId: "ext_history",
      });
      await seedRun({
        packageId: pkgId,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: null,
        endUserId: eu.id,
        status: "success",
        checkpoint: { secret: true },
      });
      const run = await seedRunningRun();
      const result = await callTool(path, bearer(run.id), "run_history", {
        fields: ["checkpoint"],
      });
      const body = JSON.parse(result.content[0]!.text) as { data: unknown[] };
      expect(body.data).toEqual([]);
    });

    it("`recall_memory` never returns another actor's archive", async () => {
      const eu = await seedEndUser({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        externalId: "ext_recall",
      });
      const run = await seedRunningRun();
      await addMemory(
        pkgId,
        ctx.defaultSpaceId,
        ctx.orgId,
        { type: "end_user", id: eu.id },
        "secret end-user memory",
        run.id,
      );
      const result = await callTool(path, bearer(run.id), "recall_memory", {});
      const body = JSON.parse(result.content[0]!.text) as { memories: unknown[] };
      expect(body.memories).toEqual([]);
    });

    it("`run_history` and `recall_memory` never return another member's run or archive", async () => {
      const other = await memberContext(ctx, "member");
      const theirs = await seedRunningRun({
        userId: other.user.id,
        status: "success",
        checkpoint: { secret: true },
      });
      await addMemory(
        pkgId,
        ctx.defaultSpaceId,
        ctx.orgId,
        { type: "user", id: other.user.id },
        "secret member memory",
        theirs.id,
      );
      const run = await seedRunningRun();
      const history = await callTool(path, bearer(run.id), "run_history", {
        fields: ["checkpoint"],
      });
      expect((JSON.parse(history.content[0]!.text) as { data: unknown[] }).data).toEqual([]);
      const recalled = await callTool(path, bearer(run.id), "recall_memory", {});
      expect((JSON.parse(recalled.content[0]!.text) as { memories: unknown[] }).memories).toEqual(
        [],
      );
    });

    it("`run_history` without `fields` returns the checkpoint and not the result", async () => {
      await seedRunningRun({ status: "success", checkpoint: { n: 1 }, result: { output: 1 } });
      const run = await seedRunningRun();
      const result = await callTool(path, bearer(run.id), "run_history", {});
      const body = JSON.parse(result.content[0]!.text) as {
        data: Array<Record<string, unknown>>;
      };
      expect(body.data).toHaveLength(1);
      expect(body.data[0]).toMatchObject({ checkpoint: { n: 1 } });
      expect(body.data[0]).not.toHaveProperty("result");
    });

    it("`run_history` excludes the current run and honours `limit` and `fields`", async () => {
      for (const [i, startedAt] of ["2026-01-01", "2026-01-02", "2026-01-03"].entries()) {
        await seedRunningRun({
          status: "success",
          startedAt: new Date(startedAt),
          checkpoint: { n: i },
          result: { output: { n: i } },
        });
      }
      const run = await seedRunningRun({ startedAt: new Date("2026-01-04") });
      const result = await callTool(path, bearer(run.id), "run_history", {
        limit: 2,
        fields: ["result"],
      });
      const body = JSON.parse(result.content[0]!.text) as {
        data: Array<Record<string, unknown>>;
      };
      expect(body.data).toHaveLength(2);
      expect(body.data.map((r) => r.id)).not.toContain(run.id);
      expect(body.data.map((r) => r.result)).toEqual([{ output: { n: 2 } }, { output: { n: 1 } }]);
      for (const entry of body.data) expect(entry).not.toHaveProperty("checkpoint");
    });

    it("recalls literal percent and underscore characters", async () => {
      const run = await seedRunningRun();
      for (const content of ["Budget 25%_used", "Budget 250 used"]) {
        await callTool(path, bearer(run.id), "note", { content });
      }
      for (const q of ["%", "_"]) {
        const result = await callTool(path, bearer(run.id), "recall_memory", { q });
        const body = JSON.parse(result.content[0]!.text) as { memories: { content: string }[] };
        expect(body.memories.map((row) => row.content)).toEqual(["Budget 25%_used"]);
      }
    });

    it("`recall_memory` honours `q` and `limit`", async () => {
      const run = await seedRunningRun();
      for (const content of ["Gmail quota", "gmail pagination", "Slack rate limit"]) {
        await callTool(path, bearer(run.id), "note", { content });
      }
      const filtered = await callTool(path, bearer(run.id), "recall_memory", { q: "GMAIL" });
      const byQuery = JSON.parse(filtered.content[0]!.text) as {
        memories: Array<{ content: string }>;
      };
      // Most recent first.
      expect(byQuery.memories.map((m) => m.content)).toEqual(["gmail pagination", "Gmail quota"]);
      const limited = await callTool(path, bearer(run.id), "recall_memory", { limit: 1 });
      const byLimit = JSON.parse(limited.content[0]!.text) as {
        memories: Array<{ content: string }>;
      };
      expect(byLimit.memories.map((m) => m.content)).toEqual(["Slack rate limit"]);
      const blank = await callTool(path, bearer(run.id), "recall_memory", { q: "   " });
      const unfiltered = JSON.parse(blank.content[0]!.text) as { memories: unknown[] };
      expect(unfiltered.memories).toHaveLength(3);
    });

    it('`note` and `pin` with `scope: "shared"` reach another actor of the space; the default does not', async () => {
      const run = await seedRunningRun();
      await callTool(path, bearer(run.id), "note", { content: "team fact", scope: "shared" });
      await callTool(path, bearer(run.id), "note", { content: "private fact" });
      await callTool(path, bearer(run.id), "pin", {
        key: "repo",
        content: { head: "abc" },
        scope: "shared",
      });
      await callTool(path, bearer(run.id), "pin", { key: "persona", content: "dry" });

      const eu = await seedEndUser({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        externalId: "ext_shared",
      });
      const other = await seedRunningRun({ userId: null, endUserId: eu.id });
      const recalled = await callTool(path, bearer(other.id), "recall_memory", {});
      const body = JSON.parse(recalled.content[0]!.text) as {
        memories: Array<{ content: string }>;
      };
      expect(body.memories.map((m) => m.content)).toEqual(["team fact"]);
      const slots = await listPinnedSlots(pkgId, ctx.defaultSpaceId, {
        type: "end_user",
        id: eu.id,
      });
      expect(slots.map((r) => r.key)).toEqual(["repo"]);
    });

    it("`note` at the archive limit is a tool error and writes nothing", async () => {
      const run = await seedRunningRun();
      await db.insert(packagePersistence).values(
        Array.from({ length: 100 }, (_, i) => ({
          packageId: pkgId,
          spaceId: ctx.defaultSpaceId,
          orgId: ctx.orgId,
          pinned: false,
          actorType: "user" as const,
          actorId: ctx.user.id,
          content: `memory ${i}`,
          runId: run.id,
        })),
      );
      const result = await callTool(path, bearer(run.id), "note", { content: "one too many" });
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain("the memory is full (100 notes)");
      const rows = await db
        .select()
        .from(packagePersistence)
        .where(eq(packagePersistence.packageId, pkgId));
      expect(rows).toHaveLength(100);
    });

    // The race itself runs on PostgreSQL (the integration job); PGlite serialises
    // statements, so there it proves the count logic.
    it("two concurrent `note` calls one below the archive limit save exactly one", async () => {
      const run = await seedRunningRun();
      await db.insert(packagePersistence).values(
        Array.from({ length: 99 }, (_, i) => ({
          packageId: pkgId,
          spaceId: ctx.defaultSpaceId,
          orgId: ctx.orgId,
          pinned: false,
          actorType: "user" as const,
          actorId: ctx.user.id,
          content: `memory ${i}`,
          runId: run.id,
        })),
      );
      const results = await Promise.all(
        ["first", "second"].map((content) => callTool(path, bearer(run.id), "note", { content })),
      );
      expect(results.filter((r) => r.isError)).toHaveLength(1);
      const rows = await db
        .select()
        .from(packagePersistence)
        .where(eq(packagePersistence.packageId, pkgId));
      expect(rows).toHaveLength(100);
    });

    it('`pin("checkpoint", <non-object>)` keeps the slot but does not write `runs.checkpoint`', async () => {
      const run = await seedRunningRun();
      const result = await callTool(path, bearer(run.id), "pin", {
        key: "checkpoint",
        content: "page 3",
      });
      expect(result.isError).toBeUndefined();
      const [snapshot] = await db
        .select({ checkpoint: runs.checkpoint })
        .from(runs)
        .where(eq(runs.id, run.id));
      expect(snapshot!.checkpoint).toBeNull();
      const slots = await listPinnedSlots(pkgId, ctx.defaultSpaceId);
      expect(slots.map((r) => [r.key, r.content])).toEqual([["checkpoint", "page 3"]]);
    });

    it("`pin` refuses a malformed key as a tool error, writing nothing", async () => {
      const run = await seedRunningRun();
      const result = await callTool(path, bearer(run.id), "pin", { key: "Bad Key", content: 1 });
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toStartWith("pin: invalid arguments — key: ");
      const rows = await db
        .select()
        .from(packagePersistence)
        .where(eq(packagePersistence.packageId, pkgId));
      expect(rows).toHaveLength(0);
    });

    it("`pin` refuses a content over the size cap as a tool error", async () => {
      const run = await seedRunningRun();
      const result = await callTool(path, bearer(run.id), "pin", {
        key: "big",
        content: "x".repeat(65 * 1024),
      });
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain("Invalid pinned slot content");
      expect(result.structuredContent).toMatchObject({ code: "invalid_request" });
      expect(await listPinnedSlots(pkgId, ctx.defaultSpaceId)).toEqual([]);
    });

    /** Fill the run actor's scope with `n` pinned slots `k0`…`k<n-1>`. */
    async function seedPinnedSlots(runId: string, n: number) {
      await db.insert(packagePersistence).values(
        Array.from({ length: n }, (_, i) => ({
          packageId: pkgId,
          spaceId: ctx.defaultSpaceId,
          orgId: ctx.orgId,
          key: `k${i}`,
          pinned: true,
          actorType: "user" as const,
          actorId: ctx.user.id,
          content: i,
          runId,
        })),
      );
    }

    it("`pin` at the slot limit refuses a new key but rewrites an existing one and the checkpoint", async () => {
      const run = await seedRunningRun();
      await seedPinnedSlots(run.id, MAX_PINNED_PER_SCOPE);

      const refused = await callTool(path, bearer(run.id), "pin", { key: "extra", content: 1 });
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent!.error).toStartWith(
        `the limit of ${MAX_PINNED_PER_SCOPE} pinned slots for this scope is reached`,
      );

      for (const [key, content] of [
        ["k0", "rewritten"],
        ["checkpoint", { cursor: 1 }],
      ] as const) {
        expect((await callTool(path, bearer(run.id), "pin", { key, content })).isError).toBe(
          undefined,
        );
      }
      // Another scope has its own budget.
      const shared = await callTool(path, bearer(run.id), "pin", {
        key: "extra",
        content: 1,
        scope: "shared",
      });
      expect(shared.isError).toBeUndefined();

      const slots = await listPinnedSlots(pkgId, ctx.defaultSpaceId);
      expect(slots).toHaveLength(MAX_PINNED_PER_SCOPE + 2);
      expect(slots.find((s) => s.key === "k0")?.content).toBe("rewritten");
      expect(slots.filter((s) => s.key === "extra").map((s) => s.actorType)).toEqual(["shared"]);
    });

    // The race itself runs on PostgreSQL (the integration job); PGlite serialises
    // statements, so there it proves the count logic.
    it("two concurrent `pin` calls on new keys one below the slot limit save exactly one", async () => {
      const run = await seedRunningRun();
      await seedPinnedSlots(run.id, MAX_PINNED_PER_SCOPE - 1);
      const results = await Promise.all(
        ["first", "second"].map((key) =>
          callTool(path, bearer(run.id), "pin", { key, content: 1 }),
        ),
      );
      expect(results.filter((r) => r.isError)).toHaveLength(1);
      expect(await listPinnedSlots(pkgId, ctx.defaultSpaceId)).toHaveLength(MAX_PINNED_PER_SCOPE);
    });

    it("a thrown handler error reaches the model as a generic tool error", async () => {
      const run = await seedRunningRun();
      // The agent deleted mid-run: the memory insert violates its foreign key.
      await db.delete(packages).where(eq(packages.id, pkgId));
      const result = await callTool(path, bearer(run.id), "note", { content: "orphan" });
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toBe("note: the platform could not complete this call");
    });

    it("`note`, `pin` and `notify` store NULs and lone surrogates sanitised", async () => {
      const run = await seedRunningRun();
      const raw = "a\u0000b\uD800";
      const safe = "a\uFFFDb\uFFFD";
      for (const [tool, args] of [
        ["note", { content: raw }],
        ["pin", { key: "persona", content: { [raw]: raw } }],
        ["notify", { title: raw, message: raw }],
      ] as const) {
        const result = await callTool(path, bearer(run.id), tool, args);
        expect(result.isError).toBeUndefined();
      }
      const rows = await db
        .select()
        .from(packagePersistence)
        .where(eq(packagePersistence.packageId, pkgId));
      expect(rows.map((r) => r.content).sort()).toEqual([safe, { [safe]: safe }].sort());
      const [notification] = await db
        .select()
        .from(notifications)
        .where(eq(notifications.runId, run.id));
      expect(notification!.payload).toMatchObject({ title: safe, message: safe });
    });

    it('`pin("checkpoint")` stores the same sanitised value in the slot and the run snapshot', async () => {
      const first = await seedRunningRun();
      const result = await callTool(path, bearer(first.id), "pin", {
        key: "checkpoint",
        content: { cursor: "a\u0000b\uD800" },
      });
      expect(result.isError).toBeUndefined();
      const safe = { cursor: "a�b�" };
      const slots = await listPinnedSlots(pkgId, ctx.defaultSpaceId);
      expect(slots.map((r) => [r.key, r.content])).toEqual([["checkpoint", safe]]);
      const [snapshot] = await db
        .select({ checkpoint: runs.checkpoint })
        .from(runs)
        .where(eq(runs.id, first.id));
      expect(snapshot!.checkpoint).toEqual(safe);
      await db.update(runs).set({ status: "success" }).where(eq(runs.id, first.id));

      const second = await seedRunningRun();
      const history = await callTool(path, bearer(second.id), "run_history", {
        fields: ["checkpoint"],
      });
      const body = JSON.parse(history.content[0]!.text) as {
        data: Array<{ id: string; checkpoint: unknown }>;
      };
      expect(body.data).toEqual([expect.objectContaining({ id: first.id, checkpoint: safe })]);
    });
  });

  describe("`run_context`", () => {
    const ORIGIN = "http://localhost:3000";

    /** What the tool answers `run`, its structured content and its text being the same. */
    async function contextOf(run: { id: string }): Promise<Record<string, unknown>> {
      const result = await callTool(path, bearer(run.id), "run_context", {});
      expect(result.isError, result.content[0]!.text).toBeUndefined();
      expect(result.structuredContent).toEqual(JSON.parse(result.content[0]!.text));
      return result.structuredContent!;
    }

    async function seedChatSession(id = `chs_${crypto.randomUUID()}`): Promise<string> {
      await db.insert(chatSessions).values({ id, orgId: ctx.orgId, userId: ctx.user.id });
      return id;
    }

    it("tells a run launched from the chat its person, its space and the conversation", async () => {
      await db
        .update(profiles)
        .set({ displayName: "Ada L.", language: "en" })
        .where(eq(profiles.id, ctx.user.id));
      await seedChatSession("chs_ada");
      const run = await seedRunningRun({ id: "run_ada", originChatSessionId: "chs_ada" });
      expect(await contextOf(run)).toEqual({
        run: {
          id: "run_ada",
          url: `${ORIGIN}/o/${ctx.orgId}/s/${ctx.defaultSpaceId}/agents/@runtoolsorg/agent/runs/run_ada`,
        },
        launched_by: "chat",
        person: {
          type: "user",
          id: ctx.user.id,
          name: "Ada L.",
          email: ctx.user.email,
          language: "en",
          role: "owner",
        },
        organization: { id: ctx.orgId, name: "Run Tools" },
        space: { id: ctx.defaultSpaceId, name: "Default", personal: false },
        chat_session: { id: "chs_ada", url: `${ORIGIN}/o/${ctx.orgId}/s/all/chat/chs_ada` },
        conversation_id: "run_ada",
        schedule: null,
      });
    });

    /** A run of this run's tree, as `start_run` creates it: its parent's actor and key, its root's id. */
    const seedChild = (parent: Awaited<ReturnType<typeof seedRun>>, id: string) =>
      seedRunningRun({
        id,
        originRunId: parent.id,
        rootRunId: parent.rootRunId ?? parent.id,
        userId: parent.userId,
        endUserId: parent.endUserId,
        apiKeyId: parent.apiKeyId,
      });

    it("gives a child and a grandchild the person and the chat conversation of their root", async () => {
      await seedChatSession("chs_tree");
      const root = await seedRunningRun({ id: "run_root", originChatSessionId: "chs_tree" });
      const child = await seedChild(root, "run_child");
      const grandchild = await seedChild(child, "run_grandchild");
      for (const [run, id] of [
        [child, "run_child"],
        [grandchild, "run_grandchild"],
      ] as const) {
        expect(await contextOf(run)).toMatchObject({
          run: { id },
          launched_by: "run",
          person: { type: "user", id: ctx.user.id },
          chat_session: {
            id: "chs_tree",
            url: `${ORIGIN}/o/${ctx.orgId}/s/all/chat/chs_tree`,
          },
          conversation_id: id,
          schedule: null,
        });
      }
    });

    it("gives a run launched through the MCP server by a run, and its child, neither person nor conversation", async () => {
      const caller = await seedRunningRun({ originChatSessionId: await seedChatSession() });
      const run = await seedRunningRun({ originRunId: caller.id });
      const child = await seedChild(run, "run_mcp_child");
      for (const launched of [run, child]) {
        expect(await contextOf(launched)).toMatchObject({
          launched_by: "run",
          person: null,
          chat_session: null,
          schedule: null,
        });
      }
    });

    it("keeps the person of a dashboard run in its child", async () => {
      const child = await seedChild(await seedRunningRun(), "run_direct_child");
      expect(await contextOf(child)).toMatchObject({
        launched_by: "run",
        person: { type: "user", id: ctx.user.id },
        chat_session: null,
      });
    });

    it("names the schedule of a scheduled run and of its descendants", async () => {
      const seeded = { packageId: pkgId, orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      await seedSchedule({
        ...seeded,
        id: "sched_daily",
        userId: ctx.user.id,
        name: "Daily digest",
      });
      await seedSchedule({ ...seeded, id: "sched_unnamed", userId: ctx.user.id });
      const run = await seedRunningRun({ scheduleId: "sched_daily" });
      expect(await contextOf(run)).toMatchObject({
        launched_by: "schedule",
        person: { type: "user", id: ctx.user.id },
        chat_session: null,
        schedule: { id: "sched_daily", name: "Daily digest" },
      });
      const grandchild = await seedChild(await seedChild(run, "run_s1"), "run_s2");
      expect(await contextOf(grandchild)).toMatchObject({
        launched_by: "run",
        schedule: { id: "sched_daily", name: "Daily digest" },
      });
      const unnamed = await seedRunningRun({ scheduleId: "sched_unnamed" });
      expect((await contextOf(unnamed)).schedule).toEqual({ id: "sched_unnamed", name: null });
    });

    it("names the end-user a schedule acts as", async () => {
      const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      const eu = await seedEndUser({ ...scope, externalId: "crm-7" });
      const actor = { userId: null, endUserId: eu.id };
      const schedule = await seedSchedule({ ...scope, ...actor, packageId: pkgId });
      const run = await seedRunningRun({ ...actor, scheduleId: schedule.id });
      expect(await contextOf(run)).toMatchObject({
        launched_by: "schedule",
        person: { type: "end_user", id: eu.id, externalId: "crm-7" },
      });
    });

    it("names nobody for a run launched with an API key alone, nor for its child", async () => {
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
      });
      const run = await seedRunningRun({ apiKeyId: key.id });
      expect(await contextOf(run)).toMatchObject({ launched_by: "api_key", person: null });
      const child = await seedChild(run, "run_key_child");
      expect(await contextOf(child)).toMatchObject({ launched_by: "run", person: null });
    });

    it("names the end-user an API key launched the run for, never their metadata", async () => {
      const key = await seedApiKey({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
      await seedEndUser({
        id: "eu_grace",
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        externalId: "crm-42",
        name: "Grace",
        email: "grace@example.com",
        metadata: { plan: "metadata-canary" },
      });
      const run = await seedRunningRun({ userId: null, endUserId: "eu_grace", apiKeyId: key.id });
      const answer = await contextOf(run);
      expect(answer).toMatchObject({ launched_by: "api_key" });
      expect(answer.person).toEqual({
        type: "end_user",
        id: "eu_grace",
        name: "Grace",
        email: "grace@example.com",
        externalId: "crm-42",
      });
      const raw = await callTool(path, bearer(run.id), "run_context", {});
      expect(JSON.stringify(raw)).not.toContain("metadata");
    });

    it("gives null for what the application did not record of its end-user", async () => {
      await seedEndUser({ id: "eu_bare", orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
      const run = await seedRunningRun({ userId: null, endUserId: "eu_bare" });
      expect(await contextOf(run)).toMatchObject({
        launched_by: "direct",
        person: { type: "end_user", id: "eu_bare", name: null, email: null, externalId: null },
      });
    });

    it("answers `direct` for a run nothing else launched, the account's name standing for a display name", async () => {
      await db.update(user).set({ name: "Account Name" }).where(eq(user.id, ctx.user.id));
      await db.update(profiles).set({ displayName: null }).where(eq(profiles.id, ctx.user.id));
      const run = await seedRunningRun();
      expect(await contextOf(run)).toMatchObject({
        launched_by: "direct",
        person: { name: "Account Name", language: "fr" },
        chat_session: null,
        schedule: null,
      });
    });

    it("names the run's actor, not the owner of the connection it uses", async () => {
      const owner = await memberContext(ctx, "admin");
      const integrationId = "@runtoolsorg/crm";
      await seedProxyIntegration(
        ctx,
        apiIntegrationManifest({
          name: integrationId,
          apiCall: { authKey: "api_key" },
          auths: { api_key: bearerApiKeyAuth(["https://api.example.test/**"]) },
        }),
      );
      const connectionId = await seedProxyConnection(owner, integrationId, "api_key", {
        token: "t",
      });
      const run = await seedRunningRun({
        resolvedConnections: {
          [integrationId]: [
            { connectionId, source: "admin_pin", label: "acct-1", accountId: "acct-1" },
          ],
        },
      });
      expect((await contextOf(run)).person).toMatchObject({ id: ctx.user.id, role: "owner" });
    });

    it("gives a continued run its own person and the id of the run that opened the chain", async () => {
      const other = await memberContext(ctx, "member");
      const first = await seedRunningRun({ id: "run_first", status: "success" });
      const second = await seedRunningRun({
        userId: other.user.id,
        previousRunId: first.id,
        conversationId: first.id,
      });
      expect(await contextOf(second)).toMatchObject({
        person: { type: "user", id: other.user.id, email: other.user.email, role: "member" },
        conversation_id: "run_first",
      });
      const key = await seedApiKey({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
      const third = await seedRunningRun({
        apiKeyId: key.id,
        previousRunId: second.id,
        conversationId: first.id,
      });
      expect(await contextOf(third)).toMatchObject({
        launched_by: "api_key",
        person: null,
        conversation_id: "run_first",
      });
    });

    it("answers null for a conversation, a schedule, an account or an agent deleted since", async () => {
      const gone = await memberContext(ctx, "member");
      const schedule = await seedSchedule({
        packageId: pkgId,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
      });
      const chatSessionId = await seedChatSession();
      const chatted = await seedRunningRun({
        originChatSessionId: chatSessionId,
        originToolCallId: "toolu_chat_1",
      });
      const scheduled = await seedRunningRun({ scheduleId: schedule.id });
      const orphan = await seedRunningRun({ userId: gone.user.id });

      expect(await contextOf(chatted)).toMatchObject({
        launched_by: "chat",
        person: { type: "user", id: ctx.user.id },
      });
      await db.delete(chatSessions).where(eq(chatSessions.id, chatSessionId));
      // Its tool call id remains, as for a run launched by a run deleted since: nobody is named.
      expect(await contextOf(chatted)).toMatchObject({
        launched_by: "direct",
        person: null,
        chat_session: null,
      });
      await db.delete(schedules).where(eq(schedules.id, schedule.id));
      expect(await contextOf(scheduled)).toMatchObject({ launched_by: "direct", schedule: null });
      await db.delete(user).where(eq(user.id, gone.user.id));
      expect((await contextOf(orphan)).person).toBeNull();
      await db.delete(packages).where(eq(packages.id, pkgId));
      expect((await contextOf(chatted)).run).toEqual({ id: chatted.id, url: null });
    });

    it("names nobody once the end-user a key launched the run for is deleted", async () => {
      const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      const key = await seedApiKey({ ...scope, createdBy: ctx.user.id });
      const eu = await seedEndUser(scope);
      const run = await seedRunningRun({ userId: null, endUserId: eu.id, apiKeyId: key.id });
      expect((await contextOf(run)).person).toMatchObject({ type: "end_user", id: eu.id });
      await db.delete(endUsers).where(eq(endUsers.id, eu.id));
      expect(await contextOf(run)).toMatchObject({ launched_by: "api_key", person: null });
    });

    it("gives a null role to a person who left the organization", async () => {
      const left = await memberContext(ctx, "member");
      const run = await seedRunningRun({ userId: left.user.id });
      await db.delete(organizationMembers).where(eq(organizationMembers.userId, left.user.id));
      expect((await contextOf(run)).person).toMatchObject({ id: left.user.id, role: null });
    });

    it("says a personal space is one, and gives an inline run its address there", async () => {
      const space = await ensurePersonalSpaceFor(ctx.orgId, ctx.user.id);
      await seedAgent({ id: "@inline/r-1", orgId: ctx.orgId, ephemeral: true });
      const run = await seedRunningRun({
        id: "run_inline",
        packageId: "@inline/r-1",
        spaceId: space.id,
      });
      expect(await contextOf(run)).toMatchObject({
        run: {
          url: `${ORIGIN}/o/${ctx.orgId}/s/${space.id}/agents/@inline/r-1/runs/run_inline`,
        },
        space: { id: space.id, personal: true },
      });
    });
  });

  describe("`notify`", () => {
    const notificationsOf = (runId: string) =>
      db.select().from(notifications).where(eq(notifications.runId, runId));

    it("notifies the run's trigger with an `agent_message` linked to the run", async () => {
      const run = await seedRunningRun();
      const result = await callTool(path, bearer(run.id), "notify", {
        title: "Invoices ready",
        message: "12 invoices await your review.",
      });
      expect(result.isError).toBeUndefined();
      const rows = await notificationsOf(run.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        recipientType: "user",
        recipientId: ctx.user.id,
        type: "agent_message",
        runId: run.id,
        payload: {
          packageId: pkgId,
          title: "Invoices ready",
          message: "12 invoices await your review.",
        },
        readAt: null,
      });
    });

    it("notifies the end-user who triggered the run", async () => {
      const eu = await seedEndUser({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        externalId: "ext_notify",
      });
      const run = await seedRunningRun({ userId: null, endUserId: eu.id });
      const result = await callTool(path, bearer(run.id), "notify", { title: "t", message: "m" });
      expect(result.isError).toBeUndefined();
      const rows = await notificationsOf(run.id);
      expect(rows.map((r) => [r.recipientType, r.recipientId])).toEqual([["end_user", eu.id]]);
    });

    it("fans an unattended run's message out to the org owners and admins", async () => {
      const admin = await memberContext(ctx, "admin");
      await memberContext(ctx, "member");
      const run = await seedRunningRun({ userId: null });
      const result = await callTool(path, bearer(run.id), "notify", { title: "t", message: "m" });
      expect(result.isError).toBeUndefined();
      const recipients = (await notificationsOf(run.id)).map((r) => r.recipientId).sort();
      expect(recipients).toEqual([ctx.user.id, admin.user.id].sort());

      const second = await callTool(path, bearer(run.id), "notify", { title: "t2", message: "m" });
      expect(second.isError).toBe(true);
      expect(await notificationsOf(run.id)).toHaveLength(2);
    });

    it("refuses arguments outside the input schema as a tool error, writing nothing", async () => {
      const run = await seedRunningRun();
      for (const args of [
        { title: "only a title" },
        { title: "", message: "m" },
        { title: "t".repeat(101), message: "m" },
        { title: "t", message: "m".repeat(501) },
      ]) {
        const result = await callTool(path, bearer(run.id), "notify", args);
        expect(result.isError).toBe(true);
        expect(result.content[0]!.text).toContain("notify: invalid arguments");
      }
      expect(await notificationsOf(run.id)).toHaveLength(0);
    });

    it("notifies the launcher of an inline run, naming the agent as stamped on the run", async () => {
      const inlineId = `@inline/r-${crypto.randomUUID()}`;
      await seedAgent({ id: inlineId, orgId: ctx.orgId, createdBy: ctx.user.id, ephemeral: true });
      const run = await seedRunningRun({ packageId: inlineId, agentName: "Invoice check" });
      const result = await callTool(path, bearer(run.id), "notify", { title: "t", message: "m" });
      expect(result.isError).toBeUndefined();
      const rows = await notificationsOf(run.id);
      expect(rows.map((r) => [r.recipientType, r.recipientId])).toEqual([["user", ctx.user.id]]);
      expect(rows[0]!.payload).toEqual({
        packageId: inlineId,
        agent_name: "Invoice check",
        title: "t",
        message: "m",
      });
    });

    it("refuses a run nobody can be notified for, writing nothing", async () => {
      // An unattended run of an org whose only member is a plain member: no owner, no admin.
      await db
        .update(organizationMembers)
        .set({ role: "member" })
        .where(eq(organizationMembers.orgId, ctx.orgId));
      const run = await seedRunningRun({ userId: null });
      const result = await callTool(path, bearer(run.id), "notify", { title: "t", message: "m" });
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain("nobody can be notified");
      expect(await notificationsOf(run.id)).toHaveLength(0);
    });

    it("notifies each recipient once per run: a second call is a tool error", async () => {
      const run = await seedRunningRun();
      await callTool(path, bearer(run.id), "notify", { title: "first", message: "m" });
      const second = await callTool(path, bearer(run.id), "notify", {
        title: "second",
        message: "m",
      });
      expect(second.isError).toBe(true);
      expect(second.content[0]!.text).toContain("already sent its notification");
      const rows = await notificationsOf(run.id);
      expect(rows.map((r) => (r.payload as { title: string }).title)).toEqual(["first"]);
    });
  });

  describe("POST /api/runs/{id}/mcp", () => {
    const path = (runId: string) => `/api/runs/${runId}/mcp`;
    const SECRET = "a".repeat(43);
    const OTHER_SECRET = "b".repeat(43);

    /** Standard Webhooks headers over the exact body, as the CLI signs its `/events`. */
    const signed =
      (secret: string) =>
      (body: string): Record<string, string> => {
        const headers = sign({
          msgId: `msg_${crypto.randomUUID()}`,
          timestampSec: Math.floor(Date.now() / 1000),
          body,
          secret,
        });
        return {
          "webhook-id": headers["webhook-id"],
          "webhook-timestamp": headers["webhook-timestamp"],
          "webhook-signature": headers["webhook-signature"],
          ...RUNNER_PROTOCOL_HEADERS,
        };
      };

    function seedRemoteRun(overrides: Partial<Parameters<typeof seedRun>[0]> = {}) {
      return seedRunningRun({
        runOrigin: "remote",
        sinkSecretEncrypted: encrypt(SECRET),
        sinkExpiresAt: new Date(Date.now() + 3_600_000),
        ...overrides,
      });
    }

    it("serves a remote run whose sink secret signs the body, in the run's actor scope", async () => {
      const run = await seedRemoteRun();
      const result = await callTool(path(run.id), signed(SECRET), "log", {
        level: "info",
        message: "from the CLI",
      });
      expect(result.isError).toBeUndefined();
      expect(await runTranscript(run.id)).toMatchObject([{ data: { message: "from the CLI" } }]);

      await callTool(path(run.id), signed(SECRET), "note", { content: "CLI fact" });
      const [memory] = await db
        .select()
        .from(packagePersistence)
        .where(eq(packagePersistence.runId, run.id));
      expect(memory).toMatchObject({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        actorType: "user",
        actorId: ctx.user.id,
      });
    });

    it("serves `run_context` to a remote run", async () => {
      const run = await seedRemoteRun();
      const result = await callTool(path(run.id), signed(SECRET), "run_context", {});
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        run: { id: run.id },
        launched_by: "direct",
        person: { type: "user", id: ctx.user.id },
      });
    });

    it("serves a signed request whatever its Origin, a cookie beside it included", async () => {
      const run = await seedRemoteRun();
      const headers = (body: string) => ({
        ...signed(SECRET)(body),
        Cookie: ctx.cookie,
        Origin: "https://elsewhere.test",
      });
      const result = await callTool(path(run.id), headers, "log", { level: "info", message: "m" });
      expect(result.isError).toBeUndefined();
      expect(await runTranscript(run.id)).toHaveLength(1);
    });

    it("answers 429 past the per-minute budget of one run", async () => {
      const run = await seedRemoteRun();
      const limited = limitedApp();
      const call = () => rpc(path(run.id), signed(SECRET), "tools/list", {}, limited);
      for (let i = 0; i < 2; i++) expect((await call()).status).toBe(200);
      expect((await call()).status).toBe(429);
    });

    it("verifies the signature before spending the run's budget", async () => {
      const run = await seedRemoteRun();
      const limited = limitedApp();
      for (let i = 0; i < 3; i++) {
        expect((await rpc(path(run.id), {}, "tools/list", {}, limited)).status).toBe(401);
      }
      for (let i = 0; i < 2; i++) {
        const { status } = await rpc(path(run.id), signed(SECRET), "tools/list", {}, limited);
        expect(status).toBe(200);
      }
    });

    it("keeps one budget per run: another run is served after one hits 429", async () => {
      const run = await seedRemoteRun();
      const other = await seedRemoteRun();
      const limited = limitedApp();
      const call = (runId: string) => rpc(path(runId), signed(SECRET), "tools/list", {}, limited);
      for (let i = 0; i < 2; i++) await call(run.id);
      expect((await call(run.id)).status).toBe(429);
      expect((await call(other.id)).status).toBe(200);
    });

    it("refuses a JSON-RPC batch with 400 `-32600`", async () => {
      const run = await seedRemoteRun();
      const message = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
      const body = JSON.stringify([message, { ...message, id: 2 }]);
      const res = await app.request(path(run.id), {
        method: "POST",
        headers: {
          ...signed(SECRET)(body),
          "content-type": "application/json",
          Accept: MCP_ACCEPT,
        },
        body,
      });
      expect(res.status).toBe(400);
      const envelope = (await res.json()) as JsonRpcEnvelope;
      expect(envelope.error?.code).toBe(-32600);
    });

    it("serves a 2026-07-28 client", async () => {
      const run = await seedRemoteRun();
      const client = await createMcpHttpClient(`http://localhost${path(run.id)}`, {
        fetch: (async (_input: URL | string, init?: RequestInit) => {
          const body = typeof init?.body === "string" ? init.body : "";
          const headers = new Headers(init?.headers);
          for (const [name, value] of Object.entries(signed(SECRET)(body))) {
            headers.set(name, value);
          }
          return app.request(path(run.id), { ...init, headers });
        }) as typeof fetch,
      });
      try {
        expect(client.getProtocol()?.era).toBe("modern");
        expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("log");
      } finally {
        await client.close();
      }
    });

    it("returns 401 without signature headers", async () => {
      const run = await seedRemoteRun();
      const { status } = await rpc(path(run.id), {}, "tools/list");
      expect(status).toBe(401);
    });

    it("returns 401 for a signature over another body", async () => {
      const run = await seedRemoteRun();
      const { status } = await rpc(path(run.id), () => signed(SECRET)("{}"), "tools/list");
      expect(status).toBe(401);
    });

    it("refuses a replayed request with 409 `message_replayed`", async () => {
      const run = await seedRemoteRun();
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      const send = (headers: Record<string, string>) =>
        app.request(path(run.id), {
          method: "POST",
          headers: { ...headers, "content-type": "application/json", Accept: MCP_ACCEPT },
          body,
        });
      const headers = signed(SECRET)(body);
      expect((await send(headers)).status).toBe(200);
      const replay = await send(headers);
      expect(replay.status).toBe(409);
      expect(((await replay.json()) as { code: string }).code).toBe("message_replayed");
    });

    it("returns 401 for a secret that is not the run's", async () => {
      const run = await seedRemoteRun();
      const { status } = await rpc(path(run.id), signed(OTHER_SECRET), "tools/list");
      expect(status).toBe(401);
    });

    it("returns 410 `run_sink_closed` once the sink is closed — a finished run", async () => {
      const run = await seedRemoteRun({ status: "success", sinkClosedAt: new Date() });
      const { status, envelope } = await rpc(path(run.id), signed(SECRET), "tools/list");
      expect(status).toBe(410);
      expect(envelope.code).toBe("run_sink_closed");
    });

    it("returns 410 `run_sink_expired` once the sink has expired", async () => {
      const run = await seedRemoteRun({ sinkExpiresAt: new Date(Date.now() - 1000) });
      const { status, envelope } = await rpc(path(run.id), signed(SECRET), "tools/list");
      expect(status).toBe(410);
      expect(envelope.code).toBe("run_sink_expired");
    });

    it("returns 404 for a platform-origin run, whose sidecar serves these tools", async () => {
      const run = await seedRemoteRun({ runOrigin: "platform" });
      const { status } = await rpc(path(run.id), signed(SECRET), "tools/list");
      expect(status).toBe(404);
    });

    it("answers 405 with `Allow: POST` to a GET", async () => {
      const run = await seedRemoteRun();
      const res = await app.request(path(run.id), {
        method: "GET",
        headers: { Accept: MCP_ACCEPT },
      });
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
    });
  });
});
