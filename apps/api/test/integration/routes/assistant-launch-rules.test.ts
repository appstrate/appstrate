// SPDX-License-Identifier: Apache-2.0

/**
 * Who may launch a person's assistant is judged before what they ask of it, at every door that
 * launches it or schedules it: a refused caller is told the same thing whatever they send. A child
 * run's door is `run-tree.test.ts`'s.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { RUNNER_PROTOCOL_HEADER, RUNNER_PROTOCOL_VERSION } from "@appstrate/afps-runtime/events";
import { dispatchEnv } from "../../../src/lib/internal-dispatch.ts";
import type { Assistant } from "../../../src/services/assistant/assistant.ts";
import { getTestApp } from "../../helpers/app.ts";
import { assistantOf, chatHeaders, runHeaders } from "../../helpers/assistant.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedAskingTurn } from "../../helpers/conversation-fixtures.ts";
import { truncateAll } from "../../helpers/db.ts";
import { inSpace, MCP_ACCEPT, mcpInstanceDispatchHeaders, mcpPath } from "../../helpers/mcp.ts";
import { seedConversation } from "../../helpers/message-fixtures.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import { flushRedis } from "../../helpers/redis.ts";
import { seedDefaultOrgModel } from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { scriptedRuns } from "../../helpers/scripted-model.ts";
import { seedApiKey, seedEndUser, seedRun, seedSchedule, seedUpload } from "../../helpers/seed.ts";

const app = getTestApp();
await registerTestPlatformApp();

type Asked = { message?: { text: string; files?: string[] }; input?: Record<string, unknown> };

/** What a request can hold. */
const contents = (file: string): Record<string, Asked> => ({
  nothing: {},
  "a blank message": { message: { text: "  " } },
  "a message": { message: { text: "Sum up my day" } },
  parameters: { input: { city: "Paris" } },
  "a message and parameters": { message: { text: "Hi" }, input: { city: "Paris" } },
  "a file": { message: { text: "Read it", files: [file] } },
});

/** Who asks. `from`: the run their request is served for, when their credential does not say it. */
interface Caller {
  headers: Record<string, string>;
  from?: string;
}
type CallerName =
  | "a colleague"
  | "an end-user"
  | "a run"
  | "a conversation"
  | "a call served for a run"
  | "its owner";

interface Door {
  method?: string;
  path: string;
  body: (asked: Asked) => unknown;
  /** Of the caller's own, those the door takes. */
  headers?: (as: Record<string, string>) => Record<string, string>;
  /** What each caller is told, `<status> <code>`, whatever they ask. */
  told: Partial<Record<CallerName, string>>;
}

interface Refusal {
  code?: string;
  /** The Responses API's. */
  error?: { code: string };
  /** An MCP tool's, around the status and the body of the route it called. */
  result?: { content: [{ text: string }] };
}

function refusalOf(status: number, { code, error, result }: Refusal): string {
  if (!result) return `${status} ${code ?? error?.code}`;
  const told = JSON.parse(result.content[0].text) as { status: number; body?: Refusal } & Refusal;
  return refusalOf(told.status, told.body ?? { code: told.code });
}

/** No run and no conversation launches it. */
const byLoop = (told: string) => ({
  "a run": told,
  "a conversation": told,
  "a call served for a run": told,
});

describe("who may launch an assistant comes before what is asked of it", () => {
  let owner: TestContext;
  let colleague: TestContext;
  let assistant: Assistant;
  let asked: Record<string, Asked>;
  let callers: Record<CallerName, Caller>;
  let own: { packageId: string; orgId: string; spaceId: string; userId: string };
  let restoreSystemPackages: () => void;
  scriptedRuns(() => restoreSystemPackages());

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    owner = await createTestContext({ orgSlug: "acme" });
    await seedDefaultOrgModel(owner);
    colleague = await memberContext(owner, "owner");
    assistant = await assistantOf(owner);
    const { spaceId } = assistant.scope;
    own = { packageId: assistant.packageId, ...assistant.scope, userId: owner.user.id };
    asked = contents(
      await seedUpload({ ...owner, defaultSpaceId: spaceId }, { name: "notes.txt", text: "Mine" }),
    );
    const key = await seedApiKey({
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      createdBy: owner.user.id,
      scopes: ["agents:run", "agents:read", "runs:read", "schedules:write"],
    });
    const endUser = await seedEndUser({ orgId: owner.orgId, spaceId: owner.defaultSpaceId });
    const runId = (await seedRun({ ...own, ofAssistant: true, status: "success" })).id;
    const space = { "X-Space-Id": spaceId };
    callers = {
      "a colleague": { headers: { ...authHeaders(colleague), ...space } },
      "an end-user": {
        headers: { Authorization: `Bearer ${key.rawKey}`, "Appstrate-User": endUser.id },
      },
      "a run": { headers: await runHeaders(owner, runId, spaceId) },
      "a conversation": { headers: chatHeaders(owner, await seedConversation(owner), spaceId) },
      "a call served for a run": {
        headers: { ...(await mcpInstanceDispatchHeaders(app, owner)), ...space },
        from: runId,
      },
      "its owner": { headers: { ...authHeaders(owner), ...space } },
    };
  });

  /** Each caller of `told` asks each thing through `door`, and is told that one alone. */
  async function refusesEach({ method, path, body, headers, told }: Door): Promise<void> {
    const answers: Record<string, Record<string, string>> = {};
    for (const caller of Object.keys(told) as CallerName[]) {
      // The limits of a door are per person, and most of these are the same one.
      await flushRedis();
      const { headers: as, from } = callers[caller];
      answers[caller] = {};
      for (const [content, what] of Object.entries(asked)) {
        const response = await app.request(
          path,
          {
            method: method ?? "POST",
            headers: { ...(headers?.(as) ?? as), "Content-Type": "application/json" },
            body: JSON.stringify(body(what)),
          },
          from === undefined
            ? undefined
            : dispatchEnv({ origin: { runId: from, toolCallId: "call_1" } }),
        );
        answers[caller][content] = refusalOf(response.status, (await response.json()) as Refusal);
      }
    }
    const same = (refusal: string) =>
      Object.fromEntries(Object.keys(asked).map((content) => [content, refusal]));
    expect(answers).toEqual(
      Object.fromEntries(Object.entries(told).map(([caller, refusal]) => [caller, same(refusal)])),
    );
  }

  it("at the launch of an agent", () =>
    refusesEach({
      path: `/api/agents/${own.packageId}/run`,
      body: (what) => what,
      told: {
        "a colleague": "404 not_found",
        "an end-user": "404 agent_not_found",
        ...byLoop("409 assistant_not_launchable_here"),
      },
    }));

  it("at the answer to its question", async () => {
    const run = await seedAskingTurn(owner, own.packageId, {
      ...own,
      versionRef: "draft",
      ofAssistant: true,
    });
    await refusesEach({
      path: `/api/runs/${run.id}/answer`,
      body: ({ message }) => ({ answers: [{ choices: ["Monthly"] }], message }),
      told: {
        "a colleague": "404 not_found",
        "an end-user": "404 not_found",
        ...byLoop("409 assistant_not_launchable_here"),
        "a call served for a run": "403 run_answer_not_yours",
      },
    });
  });

  it("at the launch on a runner outside the platform, its owner's included", () => {
    // The body names the agent, and none with a file is one: refused as such, whoever sends it.
    delete asked["a file"];
    return refusesEach({
      path: "/api/runs/remote",
      headers: (as) => ({ ...as, [RUNNER_PROTOCOL_HEADER]: RUNNER_PROTOCOL_VERSION }),
      body: (what) => ({
        spaceId: own.spaceId,
        source: { kind: "registry", packageId: own.packageId, stage: "draft" },
        ...what,
      }),
      told: {
        "a colleague": "404 not_found",
        "an end-user": "403 forbidden",
        ...byLoop("409 assistant_not_launchable_here"),
        "its owner": "409 assistant_not_launchable_here",
      },
    });
  });

  it("at the Responses API", () =>
    refusesEach({
      path: "/api/responses",
      body: ({ message }) => ({ model: own.packageId, input: message?.text ?? "" }),
      told: {
        "a colleague": "404 not_found",
        "an end-user": "404 agent_not_found",
        ...byLoop("409 assistant_not_launchable_here"),
      },
    }));

  const SCHEDULE_REFUSALS = {
    "a colleague": "404 not_found",
    "an end-user": "403 forbidden",
    ...byLoop("403 assistant_dashboard_only"),
  };

  it("at the creation of a schedule", () =>
    refusesEach({
      path: `/api/agents/${own.packageId}/schedules`,
      body: (what) => ({ cron_expression: "0 9 * * *", ...what }),
      told: SCHEDULE_REFUSALS,
    }));

  it("at the change of a schedule", async () => {
    const { id } = await seedSchedule({ ...own, message: { text: "Sum up my day" } });
    await refusesEach({
      method: "PATCH",
      path: `/api/schedules/${id}`,
      body: (what) => what,
      told: SCHEDULE_REFUSALS,
    });
  });

  it("at a schedule that would launch it for someone else", async () => {
    // No schedule holds a file: its body is refused as such, whoever sends it.
    delete asked["a file"];
    const actor = { userId: colleague.user.id };
    await refusesEach({
      path: `/api/agents/${own.packageId}/schedules`,
      body: (what) => ({ cron_expression: "0 9 * * *", actor, ...what }),
      told: { "its owner": "400 schedule_actor_invalid" },
    });
    for (const enabled of [true, false]) {
      const { id } = await seedSchedule({ ...own, enabled, message: { text: "Sum up my day" } });
      await refusesEach({
        method: "PATCH",
        path: `/api/schedules/${id}`,
        body: (what) => ({ actor, ...what }),
        told: { "its owner": enabled ? "400 schedule_actor_invalid" : "404 not_found" },
      });
    }
  });

  it("at `start_run`, over MCP", () => {
    const [scope, name] = own.packageId.split("/");
    const org = { "X-Org-Id": owner.orgId };
    return refusesEach({
      path: mcpPath(inSpace(org, own.spaceId)),
      // The URL names the space.
      headers: ({ "X-Space-Id": _, ...as }) => ({ ...as, ...org, Accept: MCP_ACCEPT }),
      body: (what) => ({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "start_run", arguments: { kind: "agent", scope, name, wait: 0, ...what } },
      }),
      told: {
        "a colleague": "404 not_found",
        "a conversation": "409 assistant_not_launchable_here",
        "a call served for a run": "409 assistant_not_launchable_here",
      },
    });
  });
});
