// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  accountPath,
  chatAgentRest,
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
  slugFormOf,
  startAgentOf,
  studioPath,
  withSpaceSegment,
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
    expect(packageRest("skill", "@acme/notes")).toBe("skills/@acme/notes");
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
        expect(address).toMatchObject({ level: "work", ...scope });
        expect(isChatAddress(address)).toBe(true);
        expect(chatConversationOf(address)).toBe(conversation ?? null);
      }
    }
  });

  it("tells the chat from the Studio's pages", () => {
    expect(isChatAddress(readAddress("/o/acme/s/all/dashboard"))).toBe(false);
    expect(isChatAddress(readAddress("/o/acme/s/all/chats"))).toBe(false);
    expect(isChatAddress(readAddress("/o/acme/s/all/assistant"))).toBe(false);
    expect(chatConversationOf(readAddress("/o/acme/s/spc_1/runs"))).toBeNull();
  });

  it("names the agent a new conversation is with, and its space where the scope does not", () => {
    const here = chatAgentRest("@acme/contrats", "spc_1", "spc_1");
    const across = chatAgentRest("@acme/contrats", "spc_1", "all");
    expect(here).toBe("chat?agent=%40acme%2Fcontrats");
    expect(across).toBe("chat?agent=%40acme%2Fcontrats&space=spc_1");
    const named = { packageId: "@acme/contrats", spaceId: "spc_1" };
    expect(startAgentOf(here.slice("chat".length), "spc_1")).toEqual(named);
    expect(startAgentOf(across.slice("chat".length), "all")).toEqual(named);
    // The scope's own space is the one, whatever else is written.
    expect(startAgentOf("?agent=%40acme%2Fcontrats&space=spc_2", "spc_1")).toEqual(named);
    expect(startAgentOf("?agent=%40acme%2Fcontrats", "all")).toEqual({ ...named, spaceId: null });
    for (const search of ["", "?agent=", "?run=run_1", "?space=spc_1"]) {
      expect(startAgentOf(search, "all")).toBeNull();
    }
  });

  it("keeps a conversation segment that does not decode as it is, never throwing", () => {
    expect(chatConversationOf(readAddress("/o/acme/s/all/chat/%E0%A4%A"))).toBe("%E0%A4%A");
  });
});

describe("withSpaceSegment", () => {
  it("replaces the space segment of a Work address, its rest and suffix kept", () => {
    const address = readAddress("/o/acme/s/spc_1/agents/@a/x");
    if (address.level !== "work") throw new Error("a Work address");
    expect(withSpaceSegment(address, "spc_2", "?q=1#tab")).toBe(
      "/o/acme/s/spc_2/agents/@a/x?q=1#tab",
    );
    expect(withSpaceSegment(address, "all")).toBe("/o/acme/s/all/agents/@a/x");
  });
});

describe("isSheetAddress", () => {
  it("is a package sheet of the Organization shell, nothing else", () => {
    expect(isSheetAddress(readAddress("/o/acme/packages/@acme/notes"))).toBe(true);
    expect(isSheetAddress(readAddress("/o/acme/packages/@acme/notes/versions/1.0.0"))).toBe(true);
    expect(isSheetAddress(readAddress("/o/acme/catalogue/skill"))).toBe(false);
    expect(isSheetAddress(readAddress("/o/acme/s/all/agents/@acme/a"))).toBe(false);
  });
});

describe("readAddress", () => {
  it("reads the frame and the scope a pathname names", () => {
    expect(readAddress("/o/acme/s/all/agents/@a/b")).toEqual({
      level: "work",
      org: "acme",
      space: "all",
      rest: "agents/@a/b",
    });
    expect(readAddress("/o/acme/s/spc_1")).toEqual({
      level: "work",
      org: "acme",
      space: "spc_1",
      rest: "",
    });
    expect(readAddress("/o/acme/settings/members")).toEqual({
      level: "organization",
      org: "acme",
      rest: "settings/members",
    });
    expect(readAddress("/o/acme")).toEqual({ level: "organization", org: "acme", rest: "" });
    expect(readAddress("/account/general")).toEqual({ level: "account", rest: "general" });
  });

  it("reads a refused space segment as the organization's, and outside `/o` and `/account` nothing", () => {
    // A refused space segment names no space; the Work shell's space gate answers it not-found.
    expect(readAddress("/o/acme/s/marketing/agents")).toEqual({
      level: "organization",
      org: "acme",
      rest: "s/marketing/agents",
    });
    expect(readAddress("/o/acme/s/spc_/agents").level).toBe("organization");
    expect(readAddress("/")).toEqual({ level: "instance" });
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
      level: "organization",
      org: "acme",
      rest: "onboarding/model",
    });
    // The steps that name no organization stay out of the grammar's scopes.
    expect(readAddress("/onboarding/create")).toEqual({ level: "instance" });
    expect(readAddress("/onboarding/waiting")).toEqual({ level: "instance" });
    expect(readAddress("/welcome")).toEqual({ level: "instance" });
  });
});

describe("slugFormOf", () => {
  const ACME = "6f1c2b9e-3d4a-4f5b-8c7d-0e1f2a3b4c5d";
  const slugIds = { acme: ACME, beta: "0b8e6a3c-1d2f-4a5b-9c8d-7e6f5a4b3c2d" };

  it("names an organization addressed by its id by its slug, the rest kept", () => {
    expect(slugFormOf(`/o/${ACME}/settings/billing`, slugIds)).toBe("/o/acme/settings/billing");
    expect(slugFormOf(`/o/${slugIds.beta}/s/spc_1/agents/@a/b/runs/run_1`, slugIds)).toBe(
      "/o/beta/s/spc_1/agents/@a/b/runs/run_1",
    );
    expect(slugFormOf(`/o/${ACME}`, slugIds)).toBe("/o/acme");
  });

  it("leaves a slug, an unknown id and an address outside an organization alone", () => {
    expect(slugFormOf("/o/acme/settings/billing", slugIds)).toBeNull();
    expect(slugFormOf("/o/9a9a9a9a-1d2f-4a5b-9c8d-7e6f5a4b3c2d/settings", slugIds)).toBeNull();
    expect(slugFormOf("/account/general", slugIds)).toBeNull();
    expect(slugFormOf(`/x/${ACME}`, slugIds)).toBeNull();
  });
});
