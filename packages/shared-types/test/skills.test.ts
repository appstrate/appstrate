// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  CHAT_SKILLS_CONTENT_BUDGET_CHARS as BUDGET,
  injectedSkills,
  resolveChatSkills,
  type ChatSkillSelection,
  type SkillContent,
} from "../src/chat/skills.ts";

const content = (id: string, body = `# ${id}`): SkillContent => ({
  packageId: id,
  version: "1.0.0",
  uri: `skill://space-1/${id.slice(1)}/skill/SKILL.md`,
  content: body,
  served: { definition: "published", version: "1.0.0", spaceId: "space-1" },
});

const resolve = (selection: ChatSkillSelection, contents: SkillContent[] = []) =>
  resolveChatSkills(selection, new Map(contents.map((skill) => [skill.packageId, skill])));

/** What the model is told of the skills left out. */
const textsOf = ({ notices }: ReturnType<typeof resolveChatSkills>) =>
  notices.map(({ text }) => text);

describe("resolveChatSkills", () => {
  it("injects nothing when no skill is pinned", () => {
    expect(resolve({ skillDiscovery: true, pinnedSkills: [] })).toEqual({
      injected: [],
      notices: [],
      skillStatus: {},
    });
  });

  for (const skillDiscovery of [true, false]) {
    it(`discovery ${skillDiscovery ? "on" : "off"}: injects the pinned skills in their stored order`, () => {
      const result = resolve({ skillDiscovery, pinnedSkills: ["@a/first", "@z/last"] }, [
        content("@z/last"),
        content("@a/first"),
      ]);
      expect(result.injected.map((s) => s.packageId)).toEqual(["@a/first", "@z/last"]);
      expect(result.notices).toEqual([]);
    });
  }

  it("notices a pinned skill that is not active here or could not be read", () => {
    const result = resolve({ skillDiscovery: true, pinnedSkills: ["@a/gone", "@z/gone"] });
    expect(result.injected).toEqual([]);
    expect(result.notices).toHaveLength(2);
    expect(result.notices.map(({ id }) => id)).toEqual(["@a/gone", "@z/gone"]);
    expect(result.notices[0]!.text).toContain("`@a/gone`");
    expect(result.notices[0]!.text).toContain("not available");
  });

  it("spends one budget across the pinned skills, in stored order", () => {
    const third = Math.floor(BUDGET / 3);
    const result = resolve(
      { skillDiscovery: false, pinnedSkills: ["@a/one", "@a/two", "@a/three"] },
      [
        content("@a/one", "x".repeat(third * 2)),
        // Over what is left after `@a/one`, though under the budget on its own.
        content("@a/two", "y".repeat(third * 2)),
        content("@a/three", "z".repeat(BUDGET - third * 2)),
      ],
    );
    expect(result.injected.map((s) => s.packageId)).toEqual(["@a/one", "@a/three"]);
    expect(textsOf(result)).toEqual([
      `The skill \`@a/two\` is pinned to this conversation but does not fit (${third * 2} characters; the injected skills share ${BUDGET}, ${BUDGET - third * 2} left).`,
    ]);
  });

  it("injects one long skill that fits the budget", () => {
    const result = resolve({ skillDiscovery: true, pinnedSkills: ["@a/art"] }, [
      content("@a/art", "a".repeat(19_735)),
    ]);
    expect(result.injected.map((s) => s.packageId)).toEqual(["@a/art"]);
    expect(result.notices).toEqual([]);
  });

  it("injects the cited skills after the pins, out of what the pins left, without a verdict", () => {
    const half = BUDGET / 2;
    const result = resolveChatSkills(
      { skillDiscovery: false, pinnedSkills: ["@a/pin"] },
      new Map([
        ["@a/pin", content("@a/pin", "p".repeat(half))],
        ["@a/new", content("@a/new", "n".repeat(half))],
        ["@a/late", content("@a/late", "l")],
      ]),
      { cited: ["@a/new", "@a/pin", "@a/late", "@a/gone"] },
    );
    expect(result.injected.map((s) => s.packageId)).toEqual(["@a/pin", "@a/new"]);
    expect(textsOf(result)).toEqual([
      `The skill \`@a/late\` named in this conversation does not fit (1 characters; the injected skills share ${BUDGET}, 0 left).`,
      "The skill `@a/gone` named in this conversation is not available here — it may have been removed, deactivated, or be out of your reach.",
    ]);
    expect(Object.keys(result.skillStatus)).toEqual(["@a/pin"]);
  });
});

describe("the assistant's own skills", () => {
  it("come first, without a verdict, and the pins share what they leave", () => {
    const result = resolveChatSkills(
      { skillDiscovery: true, pinnedSkills: ["@a/pin"] },
      new Map([
        ["@a/own", content("@a/own", "o".repeat(BUDGET - 1))],
        ["@a/pin", content("@a/pin", "pp")],
      ]),
      { own: ["@a/own", "@a/lost"] },
    );
    expect(result.injected.map((s) => s.packageId)).toEqual(["@a/own"]);
    expect(textsOf(result)).toEqual([
      "The skill `@a/lost` is one of yours but is not available here — it may have been removed, deactivated, or be out of your reach.",
      `The skill \`@a/pin\` is pinned to this conversation but does not fit (2 characters; the injected skills share ${BUDGET}, 1 left).`,
    ]);
    expect(result.skillStatus).toEqual({ "@a/pin": { status: "over_budget", chars: 2 } });
  });
});

describe("resolveChatSkills statuses", () => {
  it("gives each pin its verdict and the SKILL.md length counted against the budget", () => {
    const result = resolveChatSkills(
      { skillDiscovery: true, pinnedSkills: ["@a/big", "@a/gone", "@a/odd", "@a/ok", "@a/over"] },
      new Map<string, SkillContent | null>([
        ["@a/big", content("@a/big", "x".repeat(BUDGET - 10))],
        ["@a/odd", null],
        ["@a/ok", content("@a/ok", "y".repeat(4))],
        ["@a/over", content("@a/over", "z".repeat(7))],
      ]),
    );
    expect(result.skillStatus).toEqual({
      "@a/big": { status: "injected", chars: BUDGET - 10 },
      "@a/gone": { status: "unavailable", chars: null },
      "@a/odd": { status: "unreadable", chars: null },
      "@a/ok": { status: "injected", chars: 4 },
      // 7 characters over the 6 the injected ones leave.
      "@a/over": { status: "over_budget", chars: 7 },
    });
  });
});

describe("injectedSkills", () => {
  it("names exactly the injected definitions, never a noticed or over-budget one", () => {
    const result = resolve(
      { skillDiscovery: false, pinnedSkills: ["@a/mine", "@a/gone", "@a/big"] },
      [
        {
          ...content("@a/mine"),
          served: { definition: "draft", lockVersion: 3, spaceId: "space-1" },
        },
        content("@a/big", "x".repeat(BUDGET)),
      ],
    );
    expect(injectedSkills(result)).toEqual({
      "@a/mine": { definition: "draft", lockVersion: 3, spaceId: "space-1" },
    });
  });

  it("notices a pinned skill the platform answered malformed, and names it nowhere", () => {
    const result = resolveChatSkills(
      { skillDiscovery: true, pinnedSkills: ["@a/odd"] },
      new Map([["@a/odd", null]]),
    );
    expect(textsOf(result)).toEqual([
      "The skill `@a/odd` is pinned to this conversation but could not be read.",
    ]);
    expect(injectedSkills(result)).toEqual({});
  });

  it("is empty when nothing is injected", () => {
    expect(injectedSkills(resolve({ skillDiscovery: true, pinnedSkills: [] }))).toEqual({});
  });
});
