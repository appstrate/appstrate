// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { matchRoutes } from "react-router-dom";
import {
  accountPath,
  chatConversationOf,
  chatRest,
  isChatAddress,
  ONBOARDING_STEPS,
  onboardingPath,
  orgHomePath,
  orgPath,
  packageListRest,
  packageRest,
  parseStudioSpace,
  readAddress,
  runRest,
  sheetRest,
  isSheetAddress,
  studioPath,
} from "../addresses.ts";

describe("address builders", () => {
  it("names the organization, and in the Studio the space", () => {
    expect(studioPath({ org: "acme", space: "all" })).toBe("/o/acme/s/all/dashboard");
    expect(studioPath({ org: "acme", space: "spc_1" }, "runs")).toBe("/o/acme/s/spc_1/runs");
    expect(orgPath("acme", "settings/members")).toBe("/o/acme/settings/members");
    expect(orgPath("acme", "me/access")).toBe("/o/acme/me/access");
    expect(orgHomePath("acme")).toBe("/o/acme");
    expect(accountPath()).toBe("/account");
    expect(accountPath("security")).toBe("/account/security");
  });

  it("keeps a package id's `@` and `/` literal, the segments `:scope/:name` match", () => {
    expect(packageRest("agent", "@acme/triage")).toBe("agents/@acme/triage");
    expect(packageRest("integration", "@acme/gmail")).toBe("integrations/@acme/gmail");
    expect(sheetRest("@acme/notes")).toBe("packages/@acme/notes");
    expect(sheetRest("@acme/notes", "1.2.0-beta+1")).toBe(
      "packages/@acme/notes/versions/1.2.0-beta%2B1",
    );
    expect(packageListRest("skill")).toBe("skills");
    expect(runRest("@acme/triage", "run_1")).toBe("agents/@acme/triage/runs/run_1");
  });
});

describe("the chat's addresses", () => {
  const scopes = [
    { org: "acme", space: "all" },
    { org: "acme", space: "spc_1" },
  ] as const;

  it("is a rest of the Work scope, with and without a conversation, under `all` and in a space", () => {
    expect(studioPath(scopes[0], chatRest())).toBe("/o/acme/s/all/chat");
    expect(studioPath(scopes[1], chatRest("chs_1"))).toBe("/o/acme/s/spc_1/chat/chs_1");
    expect(chatRest("a/b")).toBe("chat/a%2Fb");
  });

  it("reads back the scope and the conversation it was built with", () => {
    for (const scope of scopes) {
      for (const conversation of [undefined, "chs_1", "a/b"]) {
        const address = readAddress(studioPath(scope, chatRest(conversation)));
        expect(address).toMatchObject({ frame: "studio", ...scope });
        expect(isChatAddress(address)).toBe(true);
        expect(chatConversationOf(address)).toBe(conversation ?? null);
      }
    }
  });

  it("tells the chat from the Studio's pages", () => {
    expect(isChatAddress(readAddress("/o/acme/s/all/dashboard"))).toBe(false);
    expect(isChatAddress(readAddress("/o/acme/s/all/chats"))).toBe(false);
    expect(chatConversationOf(readAddress("/o/acme/s/spc_1/runs"))).toBeNull();
  });

  it("reads the former organization address as no chat: the not-found screen answers it", () => {
    expect(readAddress("/o/acme/chat")).toEqual({
      frame: "organization",
      org: "acme",
      rest: "chat",
    });
    expect(readAddress("/o/acme/chat/chs_1")).toEqual({
      frame: "organization",
      org: "acme",
      rest: "chat/chs_1",
    });
    expect(isChatAddress(readAddress("/o/acme/chat/chs_1"))).toBe(false);
  });
});

describe("isSheetAddress", () => {
  it("is a package sheet of the Organization frame, nothing else", () => {
    expect(isSheetAddress(readAddress("/o/acme/packages/@acme/notes"))).toBe(true);
    expect(isSheetAddress(readAddress("/o/acme/packages/@acme/notes/versions/1.0.0"))).toBe(true);
    expect(isSheetAddress(readAddress("/o/acme/catalogue/skill"))).toBe(false);
    expect(isSheetAddress(readAddress("/o/acme/s/all/agents/@acme/a"))).toBe(false);
  });
});

describe("readAddress", () => {
  it("reads the frame and the scope a pathname names", () => {
    expect(readAddress("/o/acme/s/all/agents/@a/b")).toEqual({
      frame: "studio",
      org: "acme",
      space: "all",
      rest: "agents/@a/b",
    });
    expect(readAddress("/o/acme/s/spc_1")).toEqual({
      frame: "studio",
      org: "acme",
      space: "spc_1",
      rest: "",
    });
    expect(readAddress("/o/acme/settings/members")).toEqual({
      frame: "organization",
      org: "acme",
      rest: "settings/members",
    });
    expect(readAddress("/o/acme")).toEqual({ frame: "organization", org: "acme", rest: "" });
    expect(readAddress("/account/general")).toEqual({ frame: "account", rest: "general" });
  });

  it("reads a refused space segment as the organization's, and refuses every former address", () => {
    // A refused space segment names no Studio: the organization's address, which answers not-found.
    expect(readAddress("/o/acme/s/marketing/agents")).toEqual({
      frame: "organization",
      org: "acme",
      rest: "s/marketing/agents",
    });
    expect(readAddress("/o/acme/s/spc_/agents").frame).toBe("organization");
    expect(readAddress("/agents")).toEqual({ frame: "other" });
    expect(readAddress("/org-settings/members")).toEqual({ frame: "other" });
    expect(readAddress("/")).toEqual({ frame: "other" });
  });

  it("parses the space segment", () => {
    expect(parseStudioSpace("all")).toBe("all");
    expect(parseStudioSpace("spc_1")).toBe("spc_1");
    expect(parseStudioSpace("ALL")).toBeNull();
    expect(parseStudioSpace(undefined)).toBeNull();
  });
});

describe("onboarding addresses", () => {
  it("names the organization the steps configure", () => {
    expect(ONBOARDING_STEPS).toEqual(["plan", "model", "members", "done"]);
    expect(onboardingPath("acme", "plan")).toBe("/o/acme/onboarding/plan");
    expect(onboardingPath("acme", "done")).toBe("/o/acme/onboarding/done");
  });

  it("sends the organization's scope: the address reads as the organization's, no Studio or chat", () => {
    expect(readAddress(onboardingPath("acme", "model"))).toEqual({
      frame: "organization",
      org: "acme",
      rest: "onboarding/model",
    });
    // The steps that name no organization stay out of the grammar's scopes.
    expect(readAddress("/onboarding/create")).toEqual({ frame: "other" });
    expect(readAddress("/onboarding/waiting")).toEqual({ frame: "other" });
    expect(readAddress("/welcome")).toEqual({ frame: "other" });
  });

  it("outranks the Organization frame's not-found: each step's path wins over `/o/:org/*`", () => {
    const routes = [
      { path: "/o/:org/*", id: "frame-not-found" },
      ...ONBOARDING_STEPS.map((step) => ({ path: `/o/:org/onboarding/${step}`, id: step })),
    ];
    for (const step of ONBOARDING_STEPS) {
      const match = matchRoutes(routes, onboardingPath("acme", step));
      expect(match?.[0]?.route.id).toBe(step);
    }
    expect(matchRoutes(routes, "/o/acme/onboarding/unknown")?.[0]?.route.id).toBe(
      "frame-not-found",
    );
  });
});
