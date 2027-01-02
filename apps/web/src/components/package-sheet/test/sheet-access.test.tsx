// SPDX-License-Identifier: Apache-2.0

/** « Accès » offers to publish an agent that has no version yet: what it says before. */

import { expect, it, spyOn } from "bun:test";
import { act } from "react";
import { TooltipProvider } from "@appstrate/ui/components/tooltip";
import { installPlainDocument } from "../../../../../../packages/ui/test/plain-document.ts";
import { client } from "../../../api/client.ts";
import { ApiError } from "../../../api/errors.ts";
import { i18nReady } from "../../../i18n.ts";
import { libraryItem } from "../../../test/library-item.ts";
import { inAcme } from "../../../test/mount-node.tsx";
import { testSpace } from "../../../test/space-context.ts";
import { AudienceReach } from "../../package-audience/audience-reach.tsx";
import { SheetAccess } from "../sheet-access.tsx";

const { mount, spies, unmount } = inAcme(installPlainDocument());
await i18nReady;

const GRANTS = ["agents:read", "agents:write", "agents:share", "spaces:read"];
const SPACES = [testSpace("spc_a", GRANTS), testSpace("spc_b", GRANTS)];
const WARNING =
  "Cet agent a besoin d'un message pour fonctionner. Une plateforme qui ne prend pas en charge les messages Appstrate pourrait l'exécuter sans demande.";

it("warns that another platform may run an agent whose message is required without one", async () => {
  const said = async (required: boolean, writable = true) => {
    const row = libraryItem({
      type: "agent",
      message: { required, attachments: false },
      home_writable: writable,
      activation: SPACES.map(({ id }) => ({
        spaceId: id,
        activate: "allowed",
        deactivate: "allowed",
      })),
    });
    const packages = { agent: [row], skill: [], integration: [] };
    spies.push(
      spyOn(client, "GET").mockImplementation((async (path: string) => ({
        data:
          path === "/api/library" ? { object: "library", spaces: SPACES, packages } : { data: [] },
        response: new Response(),
      })) as never),
      ...(["POST", "PUT", "PATCH"] as const).map((method) =>
        spyOn(client, method).mockRejectedValue(
          new ApiError("package_has_no_version", "No published version", 409),
        ),
      ),
    );
    const page = await mount(
      <TooltipProvider>
        <SheetAccess row={row} />
      </TooltipProvider>,
      SPACES,
      "/o/acme/packages/@acme/notes",
    );
    await act(async () => page.propsOf(AudienceReach)[0]!.onToggle("spc_b", true));
    await page.press("Enregistrer");
    const text = page.text();
    unmount();
    return text;
  };
  const [required, optional, unwritable] = [
    await said(true),
    await said(false),
    await said(true, false),
  ];
  for (const text of [required, optional]) expect(text).toContain("Publier puis réessayer");
  expect(required).toContain(WARNING);
  expect(optional).not.toContain(WARNING);
  // Nothing to warn a reader of who cannot publish it.
  expect(unwritable).toContain("Vous n'avez pas la permission de publier ce package.");
  expect(unwritable).not.toContain(WARNING);
});
