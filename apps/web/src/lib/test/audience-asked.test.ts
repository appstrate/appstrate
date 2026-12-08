// SPDX-License-Identifier: Apache-2.0

/** `audienceAsked`: only an owner or admin, while no audience is chosen, on a refusal or a first use. */

import { describe, expect, it } from "bun:test";
import { audienceAsked } from "../catalogue-gates.ts";
import { libraryItem as pkg } from "../../test/library-item.ts";

const allowed = { allowed: true, refusal: null };
const refused = { allowed: false, refusal: "notOffered" as const };
const unused = { placements: [] };

describe("whether an activation asks the audience first", () => {
  it("asks an administrator refused in their personal space, or at the first use anywhere", () => {
    expect(audienceAsked(pkg(), refused, undefined)).toBe(true);
    expect(audienceAsked(pkg(), allowed, unused)).toBe(true);
  });

  it("does not ask once a space runs the package", () => {
    expect(audienceAsked(pkg(), allowed, pkg())).toBe(false);
    expect(audienceAsked(pkg(), allowed, undefined)).toBe(false);
  });

  it("never asks a reader who may not offer, nor for a package with an audience or a default", () => {
    const audience = { all_personal_spaces: true, all_team_spaces: false, space_ids: [] };
    for (const item of [
      pkg({ org_offerable: false }),
      pkg({ access: audience }),
      pkg({ access: { ...audience, all_personal_spaces: false, all_team_spaces: true } }),
      pkg({ active_by_default: true }),
    ]) {
      expect(audienceAsked(item, refused, undefined)).toBe(false);
      expect(audienceAsked(item, allowed, unused)).toBe(false);
    }
  });
});
