// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import {
  audienceCountText,
  audienceLeavingText,
  audienceNames,
  audienceLeaving,
  reachedAudience,
  spaceAudience,
  type ConnectionAudience,
} from "../connection-audience.ts";

await i18nReady;
await i18n.changeLanguage("fr");
const t = i18n.t.bind(i18n);

const audience: ConnectionAudience = {
  object: "connection_audience",
  spaces: [
    { id: "spc_general", open: true, member_ids: ["u_alice", "u_bob", "hidden_1"] },
    { id: "spc_finance", open: false, member_ids: ["u_alice", "hidden_2"] },
    { id: "spc_ops", open: false, member_ids: ["hidden_1"] },
  ],
  people: [
    { id: "u_alice", name: "Alice" },
    { id: "u_bob", name: "Bob" },
  ],
};

const chosen = (...space_ids: string[]) => ({ all_team_spaces: false, space_ids });
const all = { all_team_spaces: true, space_ids: [] };

describe("reachedAudience", () => {
  it("reaches nobody without a space", () => {
    expect(reachedAudience(audience, chosen())).toEqual({
      named: [],
      hidden: 0,
      total: 0,
      wholeOrg: false,
    });
  });

  it("counts a person reaching two chosen spaces once, named or not", () => {
    expect(reachedAudience(audience, chosen("spc_finance", "spc_ops"))).toEqual({
      named: [{ id: "u_alice", name: "Alice" }],
      hidden: 2,
      total: 3,
      wholeOrg: false,
    });
  });

  it("says the whole organization when an open space is reached, and every space under the axis", () => {
    const summary = reachedAudience(audience, all);
    expect(summary.wholeOrg).toBe(true);
    expect(summary.total).toBe(4);
    expect(summary.named.map((person) => person.name)).toEqual(["Alice", "Bob"]);
    expect(reachedAudience(audience, chosen("spc_general")).wholeOrg).toBe(true);
  });
});

describe("audienceLeaving", () => {
  it("leaves out whoever keeps the connection through another space", () => {
    // Alice is in General too, hidden_1 in Ops: only hidden_2 loses it.
    const leaving = audienceLeaving(
      audience,
      chosen("spc_general", "spc_finance"),
      chosen("spc_general"),
    );
    expect(leaving).toEqual({ named: [], hidden: 1, total: 1, wholeOrg: false });
  });

  it("names who loses it and says when the whole organization stops reaching it", () => {
    const leaving = audienceLeaving(audience, all, chosen("spc_ops"));
    expect(leaving.named.map((person) => person.id)).toEqual(["u_alice", "u_bob"]);
    expect(leaving.hidden).toBe(1);
    expect(leaving.wholeOrg).toBe(true);
  });
});

describe("spaceAudience", () => {
  it("counts one space's people, and is null for a space the audience does not hold", () => {
    expect(spaceAudience(audience, "spc_general")).toEqual({ count: 3, open: true });
    expect(spaceAudience(audience, "spc_unknown")).toBeNull();
  });
});

describe("the words", () => {
  it("names the first people then counts the others, in the reader's language", () => {
    const summary = reachedAudience(audience, all);
    expect(audienceNames(t, "fr", summary)).toBe("Alice, Bob et 2 autres");
    expect(audienceNames(t, "fr", summary, 1)).toBe("Alice et 3 autres");
    expect(audienceNames(t, "fr", reachedAudience(audience, chosen("spc_ops")))).toBeNull();
  });

  it("says the trigger's count, the whole organization, or the caller's empty words", () => {
    expect(audienceCountText(t, reachedAudience(audience, chosen("spc_finance")), "x")).toBe(
      "2 personnes",
    );
    expect(audienceCountText(t, reachedAudience(audience, all), "x")).toBe("Toute l'organisation");
    expect(audienceCountText(t, reachedAudience(audience, chosen()), "Vous uniquement")).toBe(
      "Vous uniquement",
    );
  });

  it("says who loses access, by name when they may be named, and nothing when nobody does", () => {
    expect(
      audienceLeavingText(t, "fr", audienceLeaving(audience, chosen("spc_finance"), chosen())),
    ).toBe("2 personnes perdront l'accès : Alice et 1 autre.");
    expect(
      audienceLeavingText(t, "fr", audienceLeaving(audience, chosen("spc_ops"), chosen())),
    ).toBe("1 personne perdra l'accès.");
    expect(
      audienceLeavingText(
        t,
        "fr",
        audienceLeaving(audience, chosen("spc_general", "spc_ops"), chosen("spc_general")),
      ),
    ).toBeNull();
  });
});
