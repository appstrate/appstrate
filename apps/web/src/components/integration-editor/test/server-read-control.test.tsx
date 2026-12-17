// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { SnapshotRefreshBlock } from "../../../lib/integration-tool-snapshot.ts";
import { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { memberSpaceClient, renderInSpace, testSpace } from "../../../test/space-context.ts";
import { ServerReadControl } from "../server-read-control.tsx";

await i18nReady;

const control = (blockedBy: SnapshotRefreshBlock | null) => (
  <ServerReadControl
    label="Relire le serveur"
    blockedBy={blockedBy}
    isPending={false}
    error={null}
    onRun={() => {}}
    buttonTestId="read"
  />
);

/** The text the reader sees under the button, the screen-reader copy left aside. */
const shownReason = (html: string) =>
  html.match(/data-testid="server-read-blocked-reason"[^>]*>([^<]*)</)?.[1] ?? null;

describe("ServerReadControl", () => {
  it("writes no reason under a button that can read the server", () => {
    const html = render(control(null));
    expect(html).not.toContain("disabled=");
    expect(shownReason(html)).toBeNull();
  });

  it("writes the refusal under the disabled button and describes the button with it", () => {
    const html = render(control("unpublished"));
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-describedby="([^"]+)"/);
    const describedBy = html.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(html).toContain(`id="${describedBy}"`);
    expect(shownReason(html)).toBe(
      "Publiez une version de l’intégration pour pouvoir lire le serveur.",
    );
  });

  it.each([
    [
      "inactive",
      "Activez l’intégration dans l’espace « Atelier » : c’est depuis cet espace que le serveur est lu.",
    ],
    [
      "no_connection",
      "L’adresse du serveur se construit avec les valeurs d’un compte : connectez d’abord un compte dans l’espace « Atelier », depuis lequel le serveur est lu.",
    ],
  ] as const)("names the space the server is read from when it is %s there", (block, reason) => {
    const html = renderInSpace(control(block), {
      spanning: true,
      spaceId: "spc_a",
      queryClient: memberSpaceClient([testSpace("spc_a", [])]),
    });
    expect(shownReason(html)).toBe(reason);
  });

  it("sends an integration inactive in a personal space to the team spaces it derives from", () => {
    const html = renderInSpace(control("inactive"), {
      spanning: true,
      spaceId: "spc_p",
      queryClient: memberSpaceClient([{ ...testSpace("spc_p", []), personal: true }]),
    });
    expect(shownReason(html)).toContain("Votre espace personnel reprend les intégrations");
    expect(shownReason(html)).not.toContain("Activez l’intégration dans l’espace");
  });

  it("falls back to the space-less sentence while the space is not known", () => {
    expect(shownReason(render(control("inactive")))).toBe(
      "Activez l’intégration dans cet espace pour lire le serveur.",
    );
  });
});
