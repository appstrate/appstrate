// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /api/runs/{id}/progress` (#2775): the read rule of `GET /api/runs/{id}`, asked of the run
 * and of every run listed below it, over a session, a message's bearer and a real MCP
 * instance token. What a run's entry holds is the service's
 * (`test/integration/services/run-progress.test.ts`).
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { transcriptStep } from "@appstrate/afps-runtime/events";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { messageHeaders } from "../../helpers/message-headers.ts";
import { invokeOperation, mintMcpInstanceToken } from "../../helpers/mcp.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import { seedAgent, seedRun, seedSpace, seedSpaceMember } from "../../helpers/seed.ts";
import { appendTranscriptEntry } from "../../../src/services/state/transcript.ts";
import type { RunProgress } from "../../../src/services/run-progress.ts";

const app = getTestApp();
await registerTestPlatformApp();

describe("GET /api/runs/{id}/progress", () => {
  /** Reads every run of the default space; the operators, their own. */
  let owner: TestContext;
  let operator: TestContext;
  let other: TestContext;
  let agentId: string;
  let otherSpaceId: string;
  /** The operator's run, and the runs of its tree by who launched them and where. */
  let rootId: string;
  let ownChild: string;
  let othersChild: string;
  let otherSpaceChild: string;

  beforeEach(async () => {
    await truncateAll();
    owner = await createTestContext({ orgSlug: "progress" });
    operator = await memberContext(owner, "member", "operator");
    other = await memberContext(owner, "member", "operator");
    agentId = `@${owner.org.slug}/agent`;
    await seedAgent({ id: agentId, orgId: owner.orgId, createdBy: owner.user.id });
    otherSpaceId = (await seedSpace({ orgId: owner.orgId, name: "Other" })).id;
    await seedSpaceMember({
      spaceId: otherSpaceId,
      userId: operator.user.id,
      presetRole: "operator",
    });

    rootId = await seed({ startedAt: new Date(Date.now() - 60_000) });
    const tree = { originRunId: rootId, rootRunId: rootId };
    ownChild = await seed(tree);
    othersChild = await seed({ ...tree, userId: other.user.id });
    otherSpaceChild = await seed({ ...tree, spaceId: otherSpaceId });
  });

  /** A living run of the operator, in the default space. */
  async function seed(overrides: Partial<Parameters<typeof seedRun>[0]> = {}): Promise<string> {
    const row = await seedRun({
      packageId: agentId,
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      userId: operator.user.id,
      status: "running",
      ...overrides,
    });
    return row.id;
  }

  async function read(who: TestContext, runId: string, spaceId = who.defaultSpaceId) {
    const res = await app.request(`/api/runs/${runId}/progress`, {
      headers: authHeaders({ ...who, defaultSpaceId: spaceId }),
    });
    return { status: res.status, body: (await res.json()) as RunProgress };
  }

  const listed = (body: unknown) => (body as RunProgress).runs.map((run) => run.id).sort();

  it("serves a reader of every run of the space the runs of that space", async () => {
    const { status, body } = await read(owner, rootId);
    expect(status).toBe(200);
    expect(body.runs[0]!.id).toBe(rootId);
    expect(listed(body)).toEqual([rootId, ownChild, othersChild].sort());
    expect(body.omitted_runs).toBe(0);
  });

  it("serves a reader of their own runs those only, naming and counting no other", async () => {
    const { status, body } = await read(operator, rootId);
    expect(status).toBe(200);
    expect(listed(body)).toEqual([rootId, ownChild].sort());
    expect(body.omitted_runs).toBe(0);
    expect(JSON.stringify(body)).not.toContain(othersChild);
  });

  it("answers the 404 of an unknown run for one the caller may not read", async () => {
    const unknown = await read(other, "run_unknown");
    expect(unknown.status).toBe(404);
    // Another member's run, though a run below it is the caller's; and a run of another space.
    for (const refused of [await read(other, rootId), await read(owner, otherSpaceChild)]) {
      expect(refused.status).toBe(404);
      const own = { instance: null, request_id: null };
      expect({ ...refused.body, ...own }).toEqual({ ...unknown.body, ...own });
    }
    expect((await read(operator, otherSpaceChild, otherSpaceId)).status).toBe(200);
  });

  describe("through invoke_operation", () => {
    const progressOf = (bearer: string, runId: string, spaceId?: string) =>
      invokeOperation(app, `/api/mcp/o/${owner.orgId}`, bearer, {
        operation_id: "getRunProgress",
        path_params: { id: runId },
        ...(spaceId ? { space_id: spaceId } : {}),
      });

    const chatBearer = (permissions: string[]) =>
      messageHeaders(operator, owner.orgId, {
        permissions,
        spaceIds: [owner.defaultSpaceId, otherSpaceId],
        restricted: false,
        originSpaceId: owner.defaultSpaceId,
      }).Authorization!.slice("Bearer ".length);

    const bearers: Array<[string, () => string | Promise<string>]> = [
      [
        "the chat's bearer",
        () => chatBearer(["chat:read", "chat:write", "mcp:read", "mcp:invoke", "runs:read"]),
      ],
      ["an MCP instance token", () => mintMcpInstanceToken(app, operator)],
    ];
    for (const [name, mint] of bearers) {
      it(`${name} reads the caller's runs in the space the call names, and no other's`, async () => {
        await appendTranscriptEntry(
          { orgId: owner.orgId },
          { runId: ownChild },
          transcriptStep("log", "info", { message: "Half of the invoices read." }),
        );
        const bearer = await mint();
        const here = await progressOf(bearer, rootId, owner.defaultSpaceId);
        expect(here.status, JSON.stringify(here.body)).toBe(200);
        expect(listed(here.body)).toEqual([rootId, ownChild].sort());
        expect(JSON.stringify(here.body)).toContain("Half of the invoices read.");
        const there = await progressOf(bearer, otherSpaceChild, otherSpaceId);
        expect(there.status, JSON.stringify(there.body)).toBe(200);
        expect(listed(there.body)).toEqual([otherSpaceChild]);
        expect((await progressOf(bearer, othersChild, owner.defaultSpaceId)).status).toBe(404);
        expect((await progressOf(bearer, otherSpaceChild, owner.defaultSpaceId)).status).toBe(404);
      });
    }
  });
});
