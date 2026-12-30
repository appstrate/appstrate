// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { StudioSpace } from "../addresses.ts";
import { chatScopeOutcome, conversationInScope, spaceSwitchTarget } from "../scope-switch.ts";

const at = (pathname: string, search = "", hash = "") => ({ pathname, search, hash });

describe("spaceSwitchTarget", () => {
  it("replaces the segment and keeps the rest of the address", () => {
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/agents/@a/b", "", "#runs"), "spc_2")).toBe(
      "/o/acme/s/spc_2/agents/@a/b#runs",
    );
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/runs"), "all")).toBe("/o/acme/s/all/runs");
  });

  it("drops the list's space filter, which narrows `all` only", () => {
    expect(spaceSwitchTarget(at("/o/acme/s/all/runs", "?space=spc_1&status=failed"), "spc_2")).toBe(
      "/o/acme/s/spc_2/runs?status=failed",
    );
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/runs", "?status=failed"), "all")).toBe(
      "/o/acme/s/all/runs?status=failed",
    );
  });

  it("lands on the dashboard when the page does not take the new scope", () => {
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/settings/members"), "all")).toBe(
      "/o/acme/s/all/dashboard",
    );
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/settings/members"), "spc_2")).toBe(
      "/o/acme/s/spc_2/settings/members",
    );
  });

  it("sends a resource of one space to its parent list in another space, keeps it under `all`", () => {
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/agents/@a/b/runs/run_1"), "spc_2")).toBe(
      "/o/acme/s/spc_2/runs",
    );
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/schedules/sch_1"), "spc_2")).toBe(
      "/o/acme/s/spc_2/schedules",
    );
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/files/fil_1"), "spc_2")).toBe(
      "/o/acme/s/spc_2/files",
    );
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/notifications/ntf_1"), "spc_2")).toBe(
      "/o/acme/s/spc_2/dashboard",
    );
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/schedules/sch_1"), "all")).toBe(
      "/o/acme/s/all/schedules/sch_1",
    );
  });

  it("opens the Studio from the Organization shell", () => {
    expect(spaceSwitchTarget(at("/o/acme/settings/members"), "all")).toBe(
      "/o/acme/s/all/dashboard",
    );
  });

  it("rewrites the chat's space, a new conversation staying new", () => {
    expect(spaceSwitchTarget(at("/o/acme/s/all/chat"), "spc_2")).toBe("/o/acme/s/spc_2/chat");
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/chat"), "all")).toBe("/o/acme/s/all/chat");
  });

  it("leaves the run a conversation was about to start from, which is of one space", () => {
    const start = at("/o/acme/s/spc_1/chat", "?run=run_1");
    expect(spaceSwitchTarget(start, "spc_2")).toBe("/o/acme/s/spc_2/chat");
    expect(spaceSwitchTarget(start, "all")).toBe("/o/acme/s/all/chat?run=run_1");
  });

  it("keeps the agent a conversation was about to start with where its space still is", () => {
    const inSpace = at("/o/acme/s/spc_1/chat", "?agent=%40acme%2Fcontrats");
    const across = at("/o/acme/s/all/chat", "?agent=%40acme%2Fcontrats&space=spc_1");
    expect(spaceSwitchTarget(inSpace, "all")).toBe(across.pathname + across.search);
    expect(spaceSwitchTarget(across, "spc_1")).toBe(inSpace.pathname + inSpace.search);
    expect(spaceSwitchTarget(inSpace, "spc_2")).toBe("/o/acme/s/spc_2/chat");
    expect(spaceSwitchTarget(across, "spc_2")).toBe("/o/acme/s/spc_2/chat");
  });

  it("keeps My assistant open: it is the same from every space", () => {
    const from = { pathname: "/o/acme/s/spc_1/assistant", search: "", hash: "" };
    expect(spaceSwitchTarget(from, "spc_2")).toBe("/o/acme/s/spc_2/assistant");
    expect(spaceSwitchTarget(from, "all")).toBe("/o/acme/s/all/assistant");
  });

  it("keeps an open conversation that belongs to the new scope", () => {
    expect(spaceSwitchTarget(at("/o/acme/s/all/chat/chs_1"), "spc_2", ["spc_1", "spc_2"])).toBe(
      "/o/acme/s/spc_2/chat/chs_1",
    );
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/chat/chs_1"), "all", ["spc_1"])).toBe(
      "/o/acme/s/all/chat/chs_1",
    );
    // Touched no space yet: every scope holds it.
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/chat/chs_1"), "spc_2", [])).toBe(
      "/o/acme/s/spc_2/chat/chs_1",
    );
  });

  it("leaves a conversation outside the new scope for that scope's chat", () => {
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/chat/chs_1"), "spc_2", ["spc_1"])).toBe(
      "/o/acme/s/spc_2/chat",
    );
    // Its spaces unknown: no conversation is kept where it may not belong.
    expect(spaceSwitchTarget(at("/o/acme/s/all/chat/chs_1"), "spc_2")).toBe("/o/acme/s/spc_2/chat");
  });
});

describe("conversationInScope", () => {
  it("holds every conversation under `all`, in a space the ones that touched it or none", () => {
    expect(conversationInScope(["spc_1"], "all")).toBe(true);
    expect(conversationInScope(["spc_1", "spc_2"], "spc_2")).toBe(true);
    expect(conversationInScope([], "spc_2")).toBe(true);
    expect(conversationInScope(["spc_1"], "spc_2")).toBe(false);
  });
});

describe("chatScopeOutcome", () => {
  const outcome = (
    spaceIds: readonly string[] | null | undefined,
    space: StudioSpace,
    seenInScope: boolean,
  ) => chatScopeOutcome({ spaceIds, space, seenInScope });

  it("shows a conversation in scope, seen or not", () => {
    expect(outcome(["spc_a"], "spc_a", false)).toBe("show");
    expect(outcome(["spc_a"], "spc_a", true)).toBe("show");
    expect(outcome([], "spc_a", false)).toBe("show");
    expect(outcome(["spc_b"], "all", false)).toBe("show");
  });

  it("answers not-found for one first met outside the scope", () => {
    expect(outcome(["spc_b"], "spc_a", false)).toBe("notFound");
  });

  it("follows one that left the scope while open to « Tous les espaces »", () => {
    expect(outcome(["spc_b"], "spc_a", true)).toBe("toAll");
  });

  it("waits for one opened cold, whose kind is unknown wherever it is", () => {
    expect(outcome(undefined, "spc_a", false)).toBe("pending");
    expect(outcome(undefined, "all", false)).toBe("pending");
  });

  it("does not wait for one the page started or showed here", () => {
    expect(outcome(undefined, "all", true)).toBe("show");
    expect(outcome(undefined, "spc_a", true)).toBe("show");
  });

  it("leaves a conversation the server does not hold to the thread", () => {
    expect(outcome(null, "spc_a", false)).toBe("show");
  });
});
