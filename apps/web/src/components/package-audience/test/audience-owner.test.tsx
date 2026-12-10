// SPDX-License-Identifier: Apache-2.0

/**
 * The owner block's schedule line: said only once known, and following « Laisser en place »; and
 * the line on an integration's OAuth clients, following that box and the kind of space left.
 */

import { describe, expect, it } from "bun:test";
import { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { AudienceOwner, ClientsFollowOwner, PreviousHomeSchedules } from "../audience-owner.tsx";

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
    keptByOffer: false,
    onOwnerChange: () => {},
    onKeepChange: () => {},
  };

  it("offers « Laisser en place » when the team home it leaves would lose it", () => {
    const html = render(<AudienceOwner {...props} />);
    expect(html).toContain('data-testid="move-home-keep"');
    expect(html).not.toContain("move-home-kept-by-offer");
  });

  it("says the organization's offer keeps it there instead, with no box to tick", () => {
    const html = render(<AudienceOwner {...props} keptByOffer />);
    expect(html).not.toContain('data-testid="move-home-keep"');
    expect(html).toContain("« Maison » le garde, avec ses réglages");
  });

  it("says why the owner is locked for a reader who may not move it", () => {
    const html = render(<AudienceOwner {...props} owner={undefined} movable={false} />);
    expect(html).toContain("peuvent en changer le propriétaire");
  });
});
