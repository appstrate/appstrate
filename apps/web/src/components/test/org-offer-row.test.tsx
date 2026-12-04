// SPDX-License-Identifier: Apache-2.0

/**
 * The audience of a package on its sheet: the line names it and offers « Modifier » to a reader
 * who may change the audience or switch the package in a space, the requests are
 * `PUT {mode}`/`DELETE …/org-offer`, and the sheet only names the spaces it runs in. The harness
 * renders static markup, so the dialog (a portal) is covered by its choices, its space list, its
 * pure rules (`lib/test/audience-spaces.test.ts`) and its wording.
 */

import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";
import type { LibraryPackageItem, LibrarySpace } from "../../hooks/use-library.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { OrgOfferRow } = await import("../org-offer-row.tsx");
const { CataloguePreview } = await import("../catalogue-preview.tsx");
const { cataloguePlacement } = await import("../../lib/catalogue-placement.ts");
const { AudienceOptions } = await import("../package-audience/audience-options.tsx");
const { AudienceSpaceList } = await import("../package-audience/audience-space-list.tsx");
const { audienceSpaceRows } = await import("../../lib/audience-spaces.ts");
const { OFFER_CHOICES, initialAudience, offerChangeNarrows } =
  await import("../../lib/org-offer-change.ts");
const { audienceAsked, setOrgOffer } = await import("../../hooks/use-library.ts");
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

describe("the audience line", () => {
  const EDIT = settingsFr["audience.editAction"];

  it("names the audience and offers « Modifier » to a reader who may change it", () => {
    const html = render(<OrgOfferRow item={pkg()} />);
    expect(html).toContain(settingsFr["audience.label"]);
    expect(html).toContain(settingsFr["audience.none.label"]);
    expect(html).toContain(settingsFr["audience.none.help"]);
    expect(html).toContain(EDIT);
  });

  it("explains each standing audience", () => {
    const admins = render(<OrgOfferRow item={pkg({ org_offer: "on_for_admins" })} />);
    expect(admins).toContain(settingsFr["audience.admins.label"]);
    expect(admins).toContain(settingsFr["audience.admins.help"]);
    const everyone = render(<OrgOfferRow item={pkg({ org_offer: "on_by_default" })} />);
    expect(everyone).toContain(settingsFr["audience.organization.label"]);
    expect(everyone).toContain(settingsFr["audience.organization.help"]);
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
    expect(html).toContain(settingsFr["audience.none.label"]);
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
        item={pkg({ org_offer: "on_by_default", org_offerable: true, active_by_default: true })}
      />,
    );
    expect(html).toContain(EDIT);
    expect(html).not.toContain(settingsFr["catalogue.orgOffer.defaultActiveHelp"]);
  });

  it("shows a standing offer as text to a reader who may not change it", () => {
    for (const [mode, label] of [
      ["on_for_admins", "audience.admins.label"],
      ["on_by_default", "audience.organization.label"],
    ] as const) {
      const html = render(
        <OrgOfferRow
          item={pkg({ org_offerable: false, home_shareable: false, org_offer: mode })}
        />,
      );
      expect(html).toContain(settingsFr[label]);
      expect(html).not.toContain(EDIT);
    }
  });

  it("takes the minimal shape of another page, not a library entry", () => {
    const html = render(
      <OrgOfferRow
        item={{
          id: "@acme/gmail",
          name: "Gmail",
          org_offer: "on_by_default",
          org_offerable: true,
          active_by_default: false,
        }}
      />,
    );
    expect(html).toContain(settingsFr["audience.label"]);
    expect(html).toContain(EDIT);
  });
});

describe("the audience choices", () => {
  it("lists the three audiences, the standing one checked", () => {
    const html = render(<AudienceOptions value="on_for_admins" onValueChange={() => {}} />);
    for (const key of [
      "audience.none.label",
      "audience.admins.label",
      "audience.organization.label",
    ] as const) {
      expect(html).toContain(settingsFr[key]);
    }
    expect(html.match(/data-checked/g)?.length ?? 0).toBeGreaterThan(0);
  });

  it("draws each audience as a title and one description, no list of consequences", () => {
    const html = render(<AudienceOptions value="none" onValueChange={() => {}} />);
    expect(html).toContain(settingsFr["audience.admins.description"]);
    expect(html).not.toContain("<li");
  });

  it("replaces an unavailable audience's description by its reason, and disables it", () => {
    const reason = settingsFr["audience.none.unavailable"];
    const html = render(
      <AudienceOptions
        value="on_for_admins"
        onValueChange={() => {}}
        unavailable={{ none: reason }}
      />,
    );
    expect(html).toContain(reason);
    expect(html).not.toContain(settingsFr["audience.none.description"]);
    expect(html).toContain("disabled");
  });
});

describe("what a change of audience does", () => {
  it("warns only when the new audience reaches fewer spaces", () => {
    expect(offerChangeNarrows("on_by_default", "on_for_admins")).toBe(true);
    expect(offerChangeNarrows("on_by_default", "none")).toBe(true);
    expect(offerChangeNarrows("on_for_admins", "none")).toBe(true);
    expect(offerChangeNarrows("none", "on_for_admins")).toBe(false);
    expect(offerChangeNarrows("on_for_admins", "on_by_default")).toBe(false);
    for (const choice of OFFER_CHOICES) expect(offerChangeNarrows(choice, choice)).toBe(false);
  });

  it("opens on the standing audience, or the narrowest one serving the activation that asked", () => {
    expect(initialAudience("on_by_default", undefined)).toBe("on_by_default");
    expect(initialAudience("none", undefined)).toBe("none");
    // A space that may take the package by itself: the activation ticks it there alone.
    expect(initialAudience("none", { offerOnly: false })).toBe("none");
    // A personal space it is not homed in: the administrators' audience is what reaches it.
    expect(initialAudience("none", { offerOnly: true })).toBe("on_for_admins");
    expect(initialAudience("on_by_default", { offerOnly: true })).toBe("on_by_default");
  });

  it("states plainly that spaces stop and their schedules are disabled", () => {
    for (const key of ["audience.withdrawWarning", "audience.narrowWarning"] as const) {
      expect(settingsFr[key]).toContain("planifications");
      expect(settingsFr[key]).toContain("s'arrêtera");
    }
  });
});

describe("whether an activation asks the audience first", () => {
  const allowed = { allowed: true, refusal: null };
  const refused = { allowed: false, refusal: "notOffered" as const };
  const unused = { placements: [] };
  const used = pkg();

  it("asks an administrator refused in their personal space", () => {
    expect(audienceAsked(pkg(), refused, undefined)).toBe(true);
  });

  it("asks at the first activation anywhere, and not once a space runs the package", () => {
    expect(audienceAsked(pkg(), allowed, unused)).toBe(true);
    expect(audienceAsked(pkg(), allowed, used)).toBe(false);
    expect(audienceAsked(pkg(), allowed, undefined)).toBe(false);
  });

  it("never asks a reader who may not offer, nor for a package with an audience or a default", () => {
    for (const item of [
      pkg({ org_offerable: false }),
      pkg({ org_offer: "on_for_admins" }),
      pkg({ active_by_default: true }),
    ]) {
      expect(audienceAsked(item, refused, undefined)).toBe(false);
      expect(audienceAsked(item, allowed, unused)).toBe(false);
    }
  });
});

describe("setOrgOffer", () => {
  afterEach(() => mock.restore());
  const ok = { response: new Response(null, { status: 200 }) } as never;

  it("offers with PUT …/org-offer, sending the mode", async () => {
    for (const mode of ["on_for_admins", "on_by_default"] as const) {
      const put = spyOn(client, "PUT").mockResolvedValue(ok);
      const del = spyOn(client, "DELETE").mockResolvedValue(ok);
      await setOrgOffer("@acme/notes", mode);
      expect(put).toHaveBeenCalledWith("/api/packages/{scope}/{name}/org-offer", {
        params: { path: { scope: "@acme", name: "notes" } },
        body: { org_offer: mode },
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
    expect(await setOrgOffer("@acme/agent", "on_for_admins")).toEqual([warning]);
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

describe("the dialog's spaces", () => {
  const SPACE_ROWS = [
    { id: "spc_a", name: "Alpha", personal: false, member: true },
    { id: "spc_b", name: "Beta", personal: false, member: true },
    { id: "spc_me", name: "Mon espace", personal: true, member: true },
  ];
  function list(item: LibraryPackageItem, next = item.org_offer ?? ("none" as const)) {
    return render(
      <AudienceSpaceList
        packageName="Notes"
        rows={audienceSpaceRows(item, SPACE_ROWS, next, {}, new Set(), "spc_b")}
        hereSpaceId="spc_b"
        hint={(spaceId) => (spaceId === "spc_a" ? "missing-in-alpha" : null)}
        onToggle={() => {}}
        onMarkRemoval={() => {}}
      />,
    );
  }

  it("gives each space a checkbox, the working space first and marked « ici »", () => {
    const html = list(pkg());
    for (const id of ["spc_a", "spc_b", "spc_me"]) {
      expect(html).toContain(`data-testid="audience-space-${id}"`);
    }
    expect(html.indexOf("audience-space-spc_b")).toBeLessThan(html.indexOf("audience-space-spc_a"));
    expect(html).toContain(settingsFr["catalogue.here"]);
  });

  it("labels a space that runs it through the offer, and one that switched it off", () => {
    const html = list(
      pkg({
        org_offer: "on_by_default",
        placements: [
          { space_id: "spc_a", via: "home", state: "active", shared_by: null },
          { space_id: "spc_b", via: "organization", state: "active", shared_by: null },
          { space_id: "spc_me", via: "organization", state: "inactive", shared_by: null },
        ],
      }),
    );
    expect(html).toContain(settingsFr["catalogue.sheet.viaOrganization"]);
    expect(html).toContain(settingsFr["catalogue.filter.inactive"]);
  });

  it("shows the projection of the chosen audience before it is saved", () => {
    // Offered to everyone from no offer: the personal space will run it through the offer.
    const html = list(pkg(), "on_by_default");
    expect(html).toContain(settingsFr["catalogue.sheet.viaOrganization"]);
  });

  it("puts the caller's hint under a space it will run in", () => {
    expect(list(pkg())).toContain("missing-in-alpha");
  });

  it("names why a space cannot be ticked", () => {
    const html = list(
      pkg({
        activation: [{ spaceId: "spc_me", activate: "not_offered", deactivate: "allowed" }],
      }),
    );
    expect(html).toContain(commonFr["library.notOffered"]);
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
    for (const org_offer of [null, "on_for_admins", "on_by_default"] as const) {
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
