// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import {
  audienceCountText,
  audienceLeavingText,
  audienceNames,
  audienceLeaving,
  reachedAudience,
  spaceAudienceText,
  type ConnectionAudience,
} from "../connection-audience.ts";

await i18nReady;
await i18n.changeLanguage("fr");
const t = i18n.t.bind(i18n);

const alice = { id: "u_alice", name: "Alice" };
const bob = { id: "u_bob", name: "Bob" };

// Design: everyone named in Design; Finance names Alice and hides one; Ops names nobody.
const audience: ConnectionAudience = {
  object: "connection_audience",
  spaces: [
    { id: "spc_general", open: true, member_count: 3, people: [alice, bob] },
    { id: "spc_design", open: false, member_count: 2, people: [alice, bob] },
    { id: "spc_finance", open: false, member_count: 2, people: [alice] },
    { id: "spc_ops", open: false, member_count: 3, people: [] },
  ],
};

const chosen = (...space_ids: string[]) => ({ all_team_spaces: false, space_ids });
const all = { all_team_spaces: true, space_ids: [] };

describe("reachedAudience", () => {
  it("reaches nobody without a space", () => {
    expect(reachedAudience(audience, chosen())).toEqual({
      named: [],
      total: 0,
      exact: true,
      wholeOrg: false,
      open: false,
    });
  });

  it("is exact for one space, named or not", () => {
    expect(reachedAudience(audience, chosen("spc_ops"))).toEqual({
      named: [],
      total: 3,
      exact: true,
      wholeOrg: false,
      open: false,
    });
  });

  it("counts a named person once across spaces, and is exact when everyone is named", () => {
    expect(reachedAudience(audience, chosen("spc_design"))).toMatchObject({
      total: 2,
      exact: true,
    });
    const summary = reachedAudience(audience, chosen("spc_design", "spc_finance"));
    expect(summary.named).toEqual([alice, bob]);
    // Finance's hidden person may be Bob: nothing ties them, so 3 is an upper bound.
    expect(summary).toMatchObject({ total: 3, exact: false });
  });

  it("says the whole organization under the axis alone", () => {
    expect(reachedAudience(audience, all).wholeOrg).toBe(true);
    const noOpen = { ...audience, spaces: audience.spaces.filter((s) => !s.open) };
    expect(reachedAudience(noOpen, all).wholeOrg).toBe(true);
    expect(reachedAudience(audience, chosen("spc_general")).wholeOrg).toBe(false);
  });

  it("counts an open space's people, everyone, exactly, whatever else is reached", () => {
    expect(reachedAudience(audience, chosen("spc_general"))).toEqual({
      named: [alice, bob],
      total: 3,
      exact: true,
      wholeOrg: false,
      open: true,
    });
    expect(reachedAudience(audience, chosen("spc_general", "spc_ops"))).toMatchObject({
      total: 3,
      exact: true,
      open: true,
    });
  });
});

describe("audienceLeaving", () => {
  it("is everyone it had when it reaches nobody after", () => {
    expect(audienceLeaving(audience, chosen("spc_ops"), chosen())).toMatchObject({
      total: 3,
      exact: true,
    });
  });

  it("names who leaves only when everyone it keeps is named", () => {
    const kept = audienceLeaving(
      audience,
      chosen("spc_design", "spc_finance"),
      chosen("spc_design"),
    );
    // Finance's hidden person may be Bob, who stays through Design, or someone who leaves.
    expect(kept).toMatchObject({ named: [], total: 1, exact: false });
    const certain = audienceLeaving(audience, chosen("spc_design"), chosen("spc_finance"));
    expect(certain).toMatchObject({ total: 1, exact: false });
    // Bob is gone from Design but may be Finance's hidden person: he is not named.
    expect(certain.named).toEqual([]);
    expect(
      audienceLeaving(
        { ...audience, spaces: [audience.spaces[1]!, { ...audience.spaces[2]!, member_count: 1 }] },
        chosen("spc_design"),
        chosen("spc_finance"),
      ),
    ).toEqual({ named: [bob], total: 1, exact: true, wholeOrg: false, open: false });
  });

  it("says when the axis stops reaching it; counts who an open space no longer holds; nothing while one keeps it", () => {
    expect(audienceLeaving(audience, all, chosen("spc_ops")).wholeOrg).toBe(true);
    expect(audienceLeaving(audience, chosen("spc_general"), chosen("spc_ops"))).toMatchObject({
      wholeOrg: false,
      total: 3,
      exact: false,
    });
    expect(
      audienceLeaving(audience, chosen("spc_general", "spc_ops"), chosen("spc_general")),
    ).toMatchObject({
      total: 0,
      wholeOrg: false,
    });
  });
});

describe("the words", () => {
  it("names the first people then counts the others, « jusqu'à » for an upper bound", () => {
    const exact = reachedAudience(audience, chosen("spc_finance"));
    expect(audienceNames(t, "fr", exact)).toBe("Alice et 1 autre");
    const bound = reachedAudience(audience, chosen("spc_design", "spc_finance"));
    expect(audienceNames(t, "fr", bound, 1)).toBe("Alice et jusqu'à 2 autres");
    expect(audienceNames(t, "fr", reachedAudience(audience, chosen("spc_ops")))).toBeNull();
  });

  it("says the trigger's count, the whole organization, or the caller's empty words", () => {
    expect(audienceCountText(t, reachedAudience(audience, chosen("spc_ops")), "x")).toBe(
      "3 personnes",
    );
    expect(
      audienceCountText(t, reachedAudience(audience, chosen("spc_design", "spc_finance")), "x"),
    ).toBe("Jusqu'à 3 personnes");
    expect(audienceCountText(t, reachedAudience(audience, all), "x")).toBe("Toute l'organisation");
    expect(audienceCountText(t, reachedAudience(audience, chosen()), "Vous uniquement")).toBe(
      "Vous uniquement",
    );
  });

  it("says each space's people: named as far as the owner sees them, else counted", () => {
    const [general, design, finance, ops] = audience.spaces;
    expect(spaceAudienceText(t, "fr", general!)).toBe("Alice, Bob et 1 autre");
    expect(spaceAudienceText(t, "fr", design!)).toBe("Alice et Bob");
    expect(spaceAudienceText(t, "fr", finance!)).toBe("Alice et 1 autre");
    expect(spaceAudienceText(t, "fr", ops!)).toBe("3 autres membres");
    expect(
      spaceAudienceText(t, "fr", {
        ...ops!,
        member_count: 4,
        people: [alice, bob, { id: "u_carol", name: "Carol" }],
      }),
    ).toBe("Alice, Bob et 2 autres");
    expect(spaceAudienceText(t, "fr", { ...design!, member_count: 0, people: [] })).toBe(
      "Aucun autre membre",
    );
  });

  it("says who loses access: by name when certain, « jusqu'à » otherwise, nothing when nobody", () => {
    expect(
      audienceLeavingText(t, "fr", audienceLeaving(audience, chosen("spc_finance"), chosen())),
    ).toBe("2 personnes perdront l'accès : Alice et 1 autre.");
    expect(
      audienceLeavingText(
        t,
        "fr",
        audienceLeaving(audience, chosen("spc_design", "spc_finance"), chosen("spc_design")),
      ),
    ).toBe("Jusqu'à 1 personne perdra l'accès.");
    expect(audienceLeavingText(t, "fr", audienceLeaving(audience, all, chosen()))).toBe(
      "Elle ne sera plus accessible à toute l'organisation.",
    );
    expect(
      audienceLeavingText(t, "fr", audienceLeaving(audience, chosen("spc_general"), chosen())),
    ).toBe("3 personnes perdront l'accès : Alice, Bob et 1 autre.");
    expect(
      audienceLeavingText(
        t,
        "fr",
        audienceLeaving(audience, chosen("spc_general", "spc_ops"), chosen("spc_general")),
      ),
    ).toBeNull();
  });
});
