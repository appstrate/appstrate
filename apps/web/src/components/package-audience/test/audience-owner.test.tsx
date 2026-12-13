// SPDX-License-Identifier: Apache-2.0

/**
 * The owner block: who edits the package and the link to the owner's members; once moving, the
 * schedule line (said only once known) and the line on an integration's OAuth clients, following
 * whether the space left keeps it and the kind of space left.
 */

import type { ReactElement } from "react";
import { describe, expect, it } from "bun:test";
import { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { AudienceOwner, ClientsFollowOwner, PreviousHomeSchedules } from "../audience-owner.tsx";
import { ownerMembersReachable } from "../owner-members.ts";
import settingsFr from "../../../locales/fr/settings.json";

await i18nReady;

describe("PreviousHomeSchedules", () => {
  it("says the schedules stay enabled, in the plural", () => {
    const html = render(<PreviousHomeSchedules state={2} keep space="Marketing" />);
    expect(html).toContain("2 planifications actives de « Marketing » resteront activées.");
  });

  it("says a single schedule will be disabled when the package is released", () => {
    const html = render(<PreviousHomeSchedules state={1} keep={false} space="Marketing" />);
    expect(html).toContain("1 planification active de « Marketing » sera désactivée.");
  });

  it("says none when there is no active schedule", () => {
    const html = render(<PreviousHomeSchedules state={0} keep space="Marketing" />);
    expect(html).toContain("Aucune planification active dans « Marketing ».");
  });

  it("falls back to a sentence without a count when unknown", () => {
    const kept = render(<PreviousHomeSchedules state="unknown" keep space="Marketing" />);
    expect(kept).toContain("Les planifications actives de « Marketing » resteront activées.");
    const released = render(
      <PreviousHomeSchedules state="unknown" keep={false} space="Marketing" />,
    );
    expect(released).toContain("seront désactivées.");
    expect(kept.replace(/<[^>]*>/g, "")).not.toMatch(/\d/);
  });

  it("renders nothing when not applicable", () => {
    expect(render(<PreviousHomeSchedules state={null} keep space="Marketing" />)).toBe("");
  });
});

describe("ClientsFollowOwner", () => {
  const props = { type: "integration", space: "Marketing" } as const;

  it("says the clients stay in place in a team space kept, and also serve the new owner", () => {
    const html = render(<ClientsFollowOwner {...props} keep team />);
    expect(html).toContain("restent en place dans « Marketing »");
    expect(html).toContain("servent aussi chez le nouveau propriétaire");
  });

  it("says the clients follow the new owner when the previous home is released", () => {
    const html = render(<ClientsFollowOwner {...props} keep={false} team />);
    expect(html).toContain("suivent le nouveau propriétaire et ne servent plus dans « Marketing »");
  });

  it("says the clients follow the new owner from a personal space, kept or not", () => {
    // A personal space outside its home takes the offer only: no client stays there by choice.
    const kept = render(<ClientsFollowOwner {...props} keep team={false} />);
    expect(kept).toBe(render(<ClientsFollowOwner {...props} keep={false} team={false} />));
    expect(kept).toContain("suivent le nouveau propriétaire");
  });

  it("says nothing for a package with no OAuth client", () => {
    expect(render(<ClientsFollowOwner type="agent" keep team space="Marketing" />)).toBe("");
  });
});

describe("AudienceOwner", () => {
  // Its links are built on the address of the page it stands in.
  const inStudio = (node: ReactElement) =>
    render(node, { initialEntries: ["/o/acme/s/all/agents/@acme/agent"] });

  const space = (id: string, name: string) => ({
    ...{ id, name, personal: false, icon: null, color: null },
    ...{ isDefault: false, access: "member" as const },
  });
  const props = {
    packageId: "@acme/agent",
    type: "agent" as const,
    home: space("spc_home", "Maison"),
    destinations: [space("spc_next", "Suite")],
    movable: true,
    owner: "spc_next",
    keep: false,
    membersReachable: false,
    onOwnerChange: () => {},
  };

  it("says what the move does in the space it leaves, with no box: its row in the list decides", () => {
    const html = inStudio(<AudienceOwner {...props} />);
    expect(html).toContain('data-testid="move-home-consequences"');
    expect(html).not.toContain('type="checkbox"');
    expect(html).not.toContain('role="checkbox"');
  });

  const settled = { ...props, owner: undefined };
  const MEMBERS = 'href="/o/acme/s/spc_home/settings/members"';

  it("says who edits the package under the owner, with the members link, once", () => {
    const html = inStudio(<AudienceOwner {...settled} membersReachable />);
    expect(html).toContain(settingsFr["packages.homeTeam"]);
    expect(html.split(MEMBERS).length - 1).toBe(1);
    const org = inStudio(<AudienceOwner {...settled} home={{ ...props.home, isDefault: true }} />);
    expect(org).toContain(settingsFr["packages.homeOrg"]);
    const integration = inStudio(<AudienceOwner {...settled} type="integration" />);
    expect(integration).toContain(settingsFr["packages.homeTeam_integration"]);
  });

  it("links the members only for a reader who may enter a team owner, and names a personal owner for its own reader only", () => {
    expect(inStudio(<AudienceOwner {...settled} />)).not.toContain(MEMBERS);
    const me = { ...props.home, personal: true };
    const own = inStudio(<AudienceOwner {...settled} home={me} />);
    expect(own).toContain(settingsFr["packages.homePersonal"]);
    expect(own).not.toContain(MEMBERS);
    const foreign = inStudio(<AudienceOwner {...settled} home={{ ...me, access: "none" }} />);
    expect(foreign).not.toContain(settingsFr["packages.homePersonal"]);
  });

  it("links the owner space's members by address from a package sheet, which names no space", () => {
    const html = render(<AudienceOwner {...settled} membersReachable />, {
      initialEntries: ["/o/acme/packages/@acme/agent"],
    });
    expect(html.split(MEMBERS).length - 1).toBe(1);
  });

  it("says the publisher once moving, not who edits it now", () => {
    const html = inStudio(<AudienceOwner {...props} membersReachable />);
    expect(html).toContain(settingsFr["packages.moveHomePublisher"]);
    expect(html).not.toContain(settingsFr["packages.homeTeam"]);
  });

  it("says why the owner is locked when no one is named as editing it", () => {
    const html = inStudio(<AudienceOwner {...settled} home={undefined} movable={false} />);
    expect(html).toContain(settingsFr["audience.ownerLocked"]);
  });
});

describe("ownerMembersReachable", () => {
  const team = {
    personal: false,
    access: "member",
    permissions: ["space-members:read"],
    shows_studio: true,
  };

  it("judges the space route the link opens, by the owner space's own grants", () => {
    expect(ownerMembersReachable(team)).toBe(true);
    // An inviter who may not list members still reaches the add-member form.
    expect(ownerMembersReachable({ ...team, permissions: ["space-members:invite"] })).toBe(true);
    // The organization's `members:read` opens the organization's page, not the space's.
    expect(ownerMembersReachable({ ...team, permissions: ["members:read"] })).toBe(false);
  });

  it("refuses a personal owner, a space the reader does not enter, and none", () => {
    expect(ownerMembersReachable({ ...team, personal: true })).toBe(false);
    expect(ownerMembersReachable({ ...team, access: "none" })).toBe(false);
    expect(ownerMembersReachable(undefined)).toBe(false);
  });
});
