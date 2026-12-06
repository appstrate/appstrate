// SPDX-License-Identifier: Apache-2.0

/**
 * The audience line of a package on its sheet (who may change it, and the « Modifier » it offers)
 * and the `PUT`/`DELETE …/org-offer` requests behind the dialog.
 */

import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";
import { libraryItem as pkg } from "../../test/library-item.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { OrgOfferRow } = await import("../org-offer-row.tsx");
const { setOrgOffer } = await import("../../hooks/use-library.ts");
const { client } = await import("../../api/client.ts");
const { render } = await import("../../test/render.tsx");
const i18nModule = await import("../../i18n.ts");
const settingsFr = (await import("../../locales/fr/settings.json")).default;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const ADMINS_ALL_TEAMS = { personal_spaces: "admins", all_team_spaces: true } as const;
const EVERYONE = { personal_spaces: "all", all_team_spaces: true } as const;

describe("the audience line", () => {
  const EDIT = settingsFr["audience.editAction"];
  const line = (personal: string, teams: string) =>
    `${settingsFr[personal as keyof typeof settingsFr]} · ${teams}`;

  it("names both axes and offers « Modifier » to a reader who may change it", () => {
    const html = render(<OrgOfferRow item={pkg()} />);
    expect(html).toContain(settingsFr["audience.label"]);
    // Its home is a team space: one team space holds it, no personal space.
    expect(html).toContain(
      line(
        "audience.personal.none.label",
        settingsFr["audience.teams.count_one"].replace("{{count}}", "1"),
      ),
    );
    expect(html).toContain(EDIT);
  });

  it("names the personal spaces reached and every team space, or how many hold it", () => {
    expect(render(<OrgOfferRow item={pkg({ org_offer: ADMINS_ALL_TEAMS })} />)).toContain(
      line("audience.personal.admins.label", settingsFr["teamSpaces.all"]),
    );
    const placed = pkg({
      org_offer: { personal_spaces: "all", all_team_spaces: false },
      placements: [
        { space_id: "spc_a", via: "home", state: "active", shared_by: null },
        { space_id: "spc_b", via: "shared", state: "inactive", shared_by: null },
      ],
    });
    expect(render(<OrgOfferRow item={placed} />)).toContain(
      line(
        "audience.personal.all.label",
        settingsFr["audience.teams.count_other"].replace("{{count}}", "2"),
      ),
    );
    const nowhere = pkg({ home_space_id: null, placements: [] });
    expect(render(<OrgOfferRow item={nowhere} />)).toContain(
      line("audience.personal.none.label", settingsFr["audience.teams.count_zero"]),
    );
  });

  it("is hidden when the package is not offerable, not offered and switchable nowhere", () => {
    const none = { org_offerable: false, home_shareable: false, home_writable: false };
    expect(render(<OrgOfferRow item={pkg(none)} />)).toBe("");
    const refused = pkg({
      ...none,
      activation: [{ spaceId: "spc_a", activate: "forbidden", deactivate: "forbidden" }],
    });
    expect(render(<OrgOfferRow item={refused} />)).toBe("");
  });

  it("offers « Modifier » to a reader who may only share it", () => {
    const html = render(<OrgOfferRow item={pkg({ org_offerable: false })} />);
    expect(html).toContain(EDIT);
  });

  it("offers « Modifier » to a reader who may only move its home, the dialog's « Changer… »", () => {
    const html = render(
      <OrgOfferRow item={pkg({ org_offerable: false, home_shareable: false })} />,
    );
    expect(html).toContain(EDIT);
  });

  it("offers « Modifier » to a reader who may only switch it in a space", () => {
    const html = render(
      <OrgOfferRow
        item={pkg({
          org_offerable: false,
          home_shareable: false,
          activation: [{ spaceId: "spc_b", activate: "allowed", deactivate: "forbidden" }],
        })}
      />,
    );
    expect(html).toContain(settingsFr["audience.personal.none.label"]);
    expect(html).toContain(EDIT);
  });

  it("shows a plain row on a package the deployment already activates, « Modifier » only for a space switch", () => {
    const html = render(
      <OrgOfferRow
        item={pkg({
          org_offerable: false,
          home_shareable: false,
          home_writable: false,
          active_by_default: true,
        })}
      />,
    );
    expect(html).toContain(settingsFr["catalogue.orgOffer.defaultActive"]);
    expect(html).not.toContain(EDIT);
    const switchable = render(
      <OrgOfferRow
        item={pkg({
          org_offerable: false,
          home_shareable: false,
          active_by_default: true,
          activation: [{ spaceId: "spc_a", activate: "allowed", deactivate: "allowed" }],
        })}
      />,
    );
    expect(switchable).toContain(settingsFr["catalogue.orgOffer.defaultActive"]);
    expect(switchable).toContain(EDIT);
  });

  it("keeps « Modifier » on an existing offer of such a package, so it can be withdrawn", () => {
    const html = render(
      <OrgOfferRow
        item={pkg({ org_offer: EVERYONE, org_offerable: true, active_by_default: true })}
      />,
    );
    expect(html).toContain(EDIT);
    expect(html).not.toContain(settingsFr["catalogue.orgOffer.defaultActiveHelp"]);
  });

  it("shows a standing offer as text to a reader who may not change it", () => {
    const html = render(
      <OrgOfferRow
        item={pkg({
          org_offerable: false,
          home_shareable: false,
          home_writable: false,
          org_offer: EVERYONE,
        })}
      />,
    );
    expect(html).toContain(line("audience.personal.all.label", settingsFr["teamSpaces.all"]));
    expect(html).not.toContain(EDIT);
  });
});

describe("setOrgOffer", () => {
  afterEach(() => mock.restore());
  const ok = { response: new Response(null, { status: 200 }) } as never;

  it("offers with PUT …/org-offer, sending both axes", async () => {
    for (const offer of [
      ADMINS_ALL_TEAMS,
      { personal_spaces: "none", all_team_spaces: true },
    ] as const) {
      const put = spyOn(client, "PUT").mockResolvedValue(ok);
      const del = spyOn(client, "DELETE").mockResolvedValue(ok);
      await setOrgOffer("@acme/notes", offer);
      expect(put).toHaveBeenCalledWith("/api/packages/{scope}/{name}/org-offer", {
        params: { path: { scope: "@acme", name: "notes" } },
        body: { personal_spaces: offer.personal_spaces, all_team_spaces: offer.all_team_spaces },
      });
      expect(del).not.toHaveBeenCalled();
      mock.restore();
    }
  });

  it("answers the warnings of the offer, and none for a withdrawal", async () => {
    const warning = {
      field: "integrations.@acme/slack",
      code: "integration_not_offered" as const,
      message: "m",
      required: true,
    };
    spyOn(client, "PUT").mockResolvedValue({
      data: { warnings: [warning] },
      response: new Response(),
    });
    spyOn(client, "DELETE").mockResolvedValue(ok);
    expect(await setOrgOffer("@acme/agent", ADMINS_ALL_TEAMS)).toEqual([warning]);
    expect(await setOrgOffer("@acme/agent", null)).toEqual([]);
  });

  it("withdraws with DELETE …/org-offer", async () => {
    const put = spyOn(client, "PUT").mockResolvedValue(ok);
    const del = spyOn(client, "DELETE").mockResolvedValue(ok);
    await setOrgOffer("@acme/notes", null);
    expect(del).toHaveBeenCalledWith("/api/packages/{scope}/{name}/org-offer", {
      params: { path: { scope: "@acme", name: "notes" } },
    });
    expect(put).not.toHaveBeenCalled();
  });
});
