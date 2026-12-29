// SPDX-License-Identifier: Apache-2.0

/** The audience line of a package on its page, read-only: changing it is the catalogue's. */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";
import { libraryItem as pkg } from "../../test/library-item.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { PackageAudienceLine } = await import("../package-audience-line.tsx");
const { render } = await import("../../test/render.tsx");
const i18nModule = await import("../../i18n.ts");
const settingsFr = (await import("../../locales/fr/settings.json")).default;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const NO_TEAMS = { all_team_spaces: false, space_ids: [] };
const ALL_TEAMS = { all_team_spaces: true, space_ids: [] };

describe("the audience line", () => {
  const teams = (count: number) =>
    settingsFr[`reach.summary.teams_${count === 1 ? "one" : "other"}`].replace(
      "{{count}}",
      String(count),
    );
  const place = (id: string, via: "home" | "shared", state: "active" | "inactive") =>
    ({ space_id: id, via, state, shared_by: null }) as const;

  it("names where it reaches, with no control of its own", () => {
    const html = render(<PackageAudienceLine item={pkg()} />);
    // Only its home holds it: nothing beyond it.
    expect(html).toContain(settingsFr["reach.summary.homeOnly"]);
    expect(html).not.toContain("<button");
  });

  it("says each space switches a system package on itself when nothing offers it", () => {
    const html = render(
      <PackageAudienceLine item={pkg({ source: "system", home_space_id: null })} />,
    );
    expect(html).toContain(settingsFr["reach.summary.eachSpace"]);
    expect(html).not.toContain(settingsFr["reach.summary.homeOnly"]);
  });

  it("says an offer reaching only team spaces reaches people, and counts the home out", () => {
    const offer = { all_team_spaces: true, space_ids: [] };
    const html = render(<PackageAudienceLine item={pkg({ access: offer })} />);
    expect(html).toContain(settingsFr["reach.team.all"]);
    const placed = pkg({
      access: { ...NO_TEAMS, space_ids: ["spc_b", "spc_c"] },
      placements: [
        place("spc_a", "home", "active"),
        place("spc_b", "shared", "inactive"),
        place("spc_c", "shared", "active"),
      ],
    });
    expect(render(<PackageAudienceLine item={placed} />)).toContain(teams(2));
  });

  it("counts the team spaces the access chooses, not a system package's own switches", () => {
    const system = pkg({
      source: "system",
      home_space_id: null,
      access: NO_TEAMS,
      placements: [
        { space_id: "spc_b", via: "system", state: "active", shared_by: null },
        { space_id: "spc_c", via: "system", state: "active", shared_by: null },
        { space_id: "spc_d", via: "system", state: "inactive", shared_by: null },
      ],
    });
    const html = render(<PackageAudienceLine item={system} />);
    // Counting its placements, active or all, would add « 2 » or « 3 espaces d'équipe ».
    expect(html).toContain(`>${settingsFr["reach.summary.eachSpace"]}<`);
    for (const count of [1, 2, 3]) expect(html).not.toContain(teams(count));
  });

  it("says so of a package the deployment already activates", () => {
    const html = render(
      <PackageAudienceLine item={pkg({ allowed_actions: [], active_by_default: true })} />,
    );
    expect(html).toContain(settingsFr["catalogue.orgOffer.defaultActive"]);
    expect(html).toContain(settingsFr["catalogue.orgOffer.defaultActiveHelp"]);
  });

  it("names an existing offer of such a package instead, so it reads as withdrawable", () => {
    const html = render(
      <PackageAudienceLine item={pkg({ access: ALL_TEAMS, active_by_default: true })} />,
    );
    expect(html).toContain(settingsFr["reach.team.all"]);
    expect(html).not.toContain(settingsFr["catalogue.orgOffer.defaultActiveHelp"]);
  });
});
