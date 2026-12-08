// SPDX-License-Identifier: Apache-2.0

/**
 * The move dialog's schedule line: said only once known, and following the "keep" checkbox; and
 * the line on an integration's OAuth clients, which follow its owner.
 */

import { describe, expect, it } from "bun:test";
import { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { ClientsFollowOwner, PreviousHomeSchedules } from "../move-home-space-dialog.tsx";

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
  it("says an integration's OAuth clients follow its owner, the previous one losing them", () => {
    const html = render(<ClientsFollowOwner type="integration" />);
    expect(html).toContain("Ses clients OAuth suivent le propriétaire");
    expect(html).toContain("planifications qui les utilisent désactivées");
  });

  it("says nothing for a package with no OAuth client", () => {
    expect(render(<ClientsFollowOwner type="agent" />)).toBe("");
  });
});
