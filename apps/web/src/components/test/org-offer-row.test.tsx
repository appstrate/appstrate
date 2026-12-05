// SPDX-License-Identifier: Apache-2.0

/**
 * The audience of a package on its sheet: the line names it on its two axes and offers
 * « Modifier » to a reader who may change the audience or switch the package in a space, the
 * requests are `PUT {personal_spaces, all_team_spaces}`/`DELETE …/org-offer`, and the sheet only
 * names the spaces it runs in. The harness renders static markup, so the dialog (a portal) is
 * covered by its personal-space control, its team-space list, its pure rules
 * (`lib/test/audience-spaces.test.ts`, `lib/test/org-offer-change.test.ts`) and its wording.
 */

import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";
import type { LibraryPackageItem, LibrarySpace } from "../../hooks/use-library.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { OrgOfferRow } = await import("../org-offer-row.tsx");
const { CataloguePreview } = await import("../catalogue-preview.tsx");
const { cataloguePlacement } = await import("../../lib/catalogue-placement.ts");
const { AudiencePersonalSpaces } = await import("../package-audience/audience-personal-spaces.tsx");
const { AudienceSpaceList } = await import("../package-audience/audience-space-list.tsx");
const { audienceSpaceRows } = await import("../../lib/audience-spaces.ts");
const { NO_OFFER } = await import("../../lib/org-offer-change.ts");
const { setOrgOffer } = await import("../../hooks/use-library.ts");
const { client } = await import("../../api/client.ts");
const { render } = await import("../../test/render.tsx");
const i18nModule = await import("../../i18n.ts");
const settingsFr = (await import("../../locales/fr/settings.json")).default;
const commonFr = (await import("../../locales/fr/common.json")).default;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const SPACES: LibrarySpace[] = [
  { id: "spc_a", name: "Alpha", isDefault: true },
  { id: "spc_b", name: "Beta", isDefault: false },
];

function pkg(overrides: Partial<LibraryPackageItem> = {}): LibraryPackageItem {
  return {
    id: "@acme/notes",
    type: "skill",
    source: "local",
    name: "Notes",
    description: "",
    home_space_id: "spc_a",
    home_writable: true,
    home_deletable: true,
    home_shareable: true,
    org_offer: null,
    org_offerable: true,
    active_by_default: false,
    activation: [],
    placements: [{ space_id: "spc_a", via: "home", state: "active", shared_by: null }],
    ...overrides,
  };
}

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
    expect(
      render(<OrgOfferRow item={pkg({ org_offerable: false, home_shareable: false })} />),
    ).toBe("");
    const refused = pkg({
      org_offerable: false,
      home_shareable: false,
      activation: [{ spaceId: "spc_a", activate: "forbidden", deactivate: "forbidden" }],
    });
    expect(render(<OrgOfferRow item={refused} />)).toBe("");
  });

  it("offers « Modifier » to a reader who may only share it", () => {
    const html = render(<OrgOfferRow item={pkg({ org_offerable: false })} />);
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
        item={pkg({ org_offerable: false, home_shareable: false, active_by_default: true })}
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
        item={pkg({ org_offerable: false, home_shareable: false, org_offer: EVERYONE })}
      />,
    );
    expect(html).toContain(line("audience.personal.all.label", settingsFr["teamSpaces.all"]));
    expect(html).not.toContain(EDIT);
  });
});

/** The opening tag of the element carrying `testId`. */
function tagOf(html: string, testId: string): string {
  const at = html.indexOf(`data-testid="${testId}"`);
  return html.slice(html.lastIndexOf("<", at), html.indexOf(">", at) + 1);
}

describe("the personal spaces' audience", () => {
  it("offers the three audiences and says where the chosen one runs", () => {
    const html = render(<AudiencePersonalSpaces value="admins" onValueChange={() => {}} />);
    expect(html).toContain(settingsFr["audience.personal.title"]);
    for (const choice of ["none", "admins", "all"] as const) {
      expect(html).toContain(`data-testid="audience-personal-${choice}"`);
      expect(html).toContain(settingsFr[`audience.personal.${choice}.label`]);
    }
    expect(html).toContain(settingsFr["audience.personal.admins.help"]);
    expect(html).not.toContain(settingsFr["audience.personal.all.help"]);
  });

  it("disables an audience that cannot serve, and says why", () => {
    const reason = settingsFr["audience.personal.activationNeedsOffer"];
    const html = render(
      <AudiencePersonalSpaces
        value="admins"
        onValueChange={() => {}}
        unavailable={{ choice: "none", reason }}
      />,
    );
    expect(html).toContain(reason);
    const none = tagOf(html, "audience-personal-none");
    expect(none).toContain("disabled");
    // The reason describes the choice it disables.
    const reasonId = /aria-describedby="([^"]+)"/.exec(none)?.[1];
    expect(html).toContain(`id="${reasonId}"`);
    expect(html.slice(html.indexOf(`id="${reasonId}"`))).toContain(reason);
  });

  it("reads as one choice: a radio group described by the chosen audience's line", () => {
    const html = render(<AudiencePersonalSpaces value="admins" onValueChange={() => {}} />);
    const group = /<[^>]*role="radiogroup"[^>]*>/.exec(html)?.[0] ?? "";
    const helpId = /aria-describedby="([^"]+)"/.exec(group)?.[1];
    expect(html.slice(html.indexOf(`id="${helpId}"`))).toContain(
      settingsFr["audience.personal.admins.help"],
    );
    expect(tagOf(html, "audience-personal-admins")).toContain('aria-checked="true"');
    expect(tagOf(html, "audience-personal-all")).toContain('aria-checked="false"');
    expect(tagOf(html, "audience-personal-all")).toContain('role="radio"');
    expect(html).not.toContain("aria-pressed");
  });

  it("states plainly, on each axis, that spaces stop and their schedules are disabled", () => {
    for (const key of [
      "audience.personal.narrowWarning",
      "audience.teams.narrowWarning",
    ] as const) {
      expect(settingsFr[key]).toContain("planifications");
      expect(settingsFr[key]).toContain("s'arrêtera");
    }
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

describe("the dialog's team spaces", () => {
  const SPACE_ROWS = [
    { id: "spc_a", name: "Alpha", icon: null, color: null, personal: false, member: true },
    { id: "spc_b", name: "Beta", icon: null, color: null, personal: false, member: true },
    { id: "spc_me", name: "Mon espace", icon: null, color: null, personal: true, member: true },
  ];
  function list(item: LibraryPackageItem, next = item.org_offer ?? NO_OFFER, all = false) {
    const rows = audienceSpaceRows(item, SPACE_ROWS, next, {}, new Set(), {
      workingSpaceId: "spc_b",
    });
    return render(
      <AudienceSpaceList
        rows={rows.filter((row) => !row.personal)}
        hereSpaceId="spc_b"
        hint={(spaceId) => (spaceId === "spc_a" ? "missing-in-alpha" : null)}
        onToggle={() => {}}
        onMarkRemoval={() => {}}
        all={all}
        onAllChange={() => {}}
        allSummary="all-summary"
      />,
    );
  }

  it("gives each team space a checkbox, the working space first and marked « ici », never a personal one", () => {
    const html = list(pkg());
    for (const id of ["spc_a", "spc_b"]) {
      expect(html).toContain(`data-testid="audience-space-${id}"`);
    }
    expect(html).not.toContain("audience-space-spc_me");
    expect(html.indexOf("audience-space-spc_b")).toBeLessThan(html.indexOf("audience-space-spc_a"));
    expect(html).toContain(settingsFr["catalogue.here"]);
    expect(html).toContain('data-testid="audience-space-all"');
  });

  it("stands the summary for the list while every team space is reached", () => {
    const html = list(pkg({ org_offer: EVERYONE }), EVERYONE, true);
    expect(html).toContain("all-summary");
    expect(html).not.toContain("audience-space-spc_a");
  });

  it("labels a space that runs it through the offer, and one that switched it off", () => {
    const html = list(
      pkg({
        org_offer: { personal_spaces: "none", all_team_spaces: true },
        home_space_id: null,
        placements: [
          { space_id: "spc_a", via: "organization", state: "inactive", shared_by: null },
          { space_id: "spc_b", via: "organization", state: "active", shared_by: null },
        ],
      }),
    );
    expect(html).toContain(settingsFr["catalogue.sheet.viaOrganization"]);
    expect(html).toContain(settingsFr["catalogue.filter.inactive"]);
  });

  it("shows the projection of the chosen offer before it is saved", () => {
    // Offered to every team space from no offer: Beta will run it through the offer.
    const html = list(pkg(), { personal_spaces: "none", all_team_spaces: true });
    expect(html).toContain(settingsFr["catalogue.sheet.viaOrganization"]);
  });

  it("puts the caller's hint under a space it will run in", () => {
    expect(list(pkg())).toContain("missing-in-alpha");
  });

  it("names why a space cannot be ticked", () => {
    const html = list(
      pkg({
        home_shareable: false,
        activation: [{ spaceId: "spc_b", activate: "forbidden", deactivate: "forbidden" }],
      }),
    );
    expect(html).toContain(commonFr["library.cannotActivate"]);
  });
});

describe("the sheet's spaces", () => {
  function sheet(item: LibraryPackageItem): string {
    return render(
      <CataloguePreview
        item={item}
        type="skill"
        icon={null}
        spaces={SPACES}
        placement={cataloguePlacement(item, "spc_a")}
        integrations={[]}
        agents={[]}
      />,
      { queryClient: new QueryClient() },
    );
  }

  it("names the spaces it runs in, whatever the audience, with no switch", () => {
    for (const org_offer of [null, ADMINS_ALL_TEAMS, EVERYONE]) {
      const html = sheet(
        pkg({
          org_offer,
          placements: [
            { space_id: "spc_a", via: "home", state: "active", shared_by: null },
            { space_id: "spc_b", via: "shared", state: "inactive", shared_by: null },
          ],
        }),
      );
      expect(html).toContain("package-audience-row");
      expect(html).toContain(`${settingsFr["catalogue.sheet.activeIn"].split("{{")[0]}Alpha`);
      expect(html).not.toContain('role="switch"');
    }
  });

  it("says it runs nowhere yet", () => {
    const html = sheet(pkg({ placements: [] }));
    expect(html).toContain(settingsFr["catalogue.activeNowhere"]);
  });
});
