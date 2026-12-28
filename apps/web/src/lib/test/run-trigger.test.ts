// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { makeRun } from "../../test/run-fixture.ts";
import { getRunTriggerActor, getRunTriggerType } from "../run-trigger.ts";

const bare = { user_name: null, scheduleId: null, metadata: null };

describe("getRunTriggerType", () => {
  it("names the parent run before what a child inherits from it", () => {
    const inherited = { apiKeyId: "key_1", api_key_name: "CI", endUserId: "eu_1" };
    const child = { origin_run_id: "run_p", root_run_id: "run_p" };
    expect(getRunTriggerType(makeRun({ ...inherited, ...child }))).toBe("parent");
    // Launched through the MCP server: no tree. Its parent deleted: the root alone says it.
    expect(getRunTriggerType(makeRun({ ...bare, ...child, root_run_id: null }))).toBe("parent");
    expect(getRunTriggerType(makeRun({ ...bare, ...child, origin_run_id: null }))).toBe("parent");
  });

  it("names the chat before what the message records beside it", () => {
    const run = makeRun({ message_session_id: "chs_1", runner_kind: "cli" });
    expect(getRunTriggerType(run)).toBe("message");
  });

  it("names a schedule before the rest of what the run records", () => {
    const run = makeRun({ scheduleId: "sch_1", api_key_name: "CI", runner_kind: "cli" });
    expect(getRunTriggerType(run)).toBe("schedule");
  });

  it("tells the CLI, an API key and an end-user apart", () => {
    expect(getRunTriggerType(makeRun({ ...bare, runner_kind: "cli", apiKeyId: "key_1" }))).toBe(
      "cli",
    );
    expect(getRunTriggerType(makeRun({ ...bare, api_key_name: "CI" }))).toBe("api");
    expect(getRunTriggerType(makeRun({ ...bare, endUserId: "eu_1" }))).toBe("endUser");
  });

  it("falls back to manual rather than guessing from the runner", () => {
    expect(getRunTriggerType(makeRun({ ...bare, runner_kind: "platform" }))).toBe("manual");
  });
});

describe("getRunTriggerActor", () => {
  it("names the end-user, else the member, else the API key", () => {
    const all = { end_user_name: "Eve", user_name: "Alice", api_key_name: "CI" };
    expect(getRunTriggerActor(makeRun(all))).toBe("Eve");
    expect(getRunTriggerActor(makeRun({ ...all, end_user_name: null }))).toBe("Alice");
    expect(getRunTriggerActor(makeRun({ api_key_name: "CI", user_name: null }))).toBe("CI");
    expect(getRunTriggerActor(makeRun({ user_name: null }))).toBeNull();
  });
});
