// SPDX-License-Identifier: Apache-2.0

/** What the sheet of an agent says as it hands it over: one whose message is required, as it leaves. */

import { expect, it, spyOn } from "bun:test";
import { act } from "react";
import { Route, Routes } from "react-router";
import { toast } from "sonner";
import type { AgentDetail } from "@appstrate/shared-types";
import { TooltipProvider } from "@appstrate/ui/components/tooltip";
import { installPlainDocument } from "../../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../../test/fake-storage.ts";
import { libraryItem } from "../../../test/library-item.ts";
import { reporter } from "../../../test/agent-detail.ts";

const container = installPlainDocument();
installSpaStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

// The theme store writes to the document as it loads.
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: { documentElement: { classList: { add() {}, remove() {} } }, querySelector: () => null },
});
const { client } = await import("../../../api/client.ts");
const { i18nReady } = await import("../../../i18n.ts");
const { inAcme } = await import("../../../test/mount-node.tsx");
const { testSpace } = await import("../../../test/space-context.ts");
const { PackageSheetPage } = await import("../../../pages/package-sheet.tsx");
const { ShellFrameProvider, HeaderSlotOutlet } = await import("../../shell-header-slots.tsx");
const { PackageActionsMenu } = await import("../../package-detail/package-actions-menu.tsx");

Reflect.deleteProperty(globalThis, "document");

const { mount, unmount, spies } = inAcme(container);
await i18nReady;

const ID = "@acme/reporter";
const SPACES = [testSpace("spc_a", ["agents:read", "agents:write", "spaces:read"])];
const WARNING =
  "Cet agent a besoin d'un message pour fonctionner. Une plateforme qui ne prend pas en charge les messages Appstrate pourrait l'exécuter sans demande.";

type Message = AgentDetail["message"];
const NEEDED: Message = { required: true, attachments: false };
const OFFERED: Message = { required: false, attachments: true };

const manifest = (message: Message) => ({
  name: ID,
  version: "1.0.0",
  _meta: { "dev.appstrate/interaction": message ? { message } : {} },
});

/**
 * What is asked of the server and what is said, as each export of the agent is chosen: on its page,
 * which shows `shown` and, for a draft `ahead` of it, whose last version holds `last`; else at the
 * address of the version that holds `old`.
 */
async function exporting({ shown, last, old }: { shown: Message; last?: Message; old?: Message }) {
  const asked: string[] = [];
  const answer = (path: string, version?: string): unknown => {
    if (path === "/api/library") {
      const agent = [libraryItem({ id: ID, type: "agent", name: "Rapporteur" })];
      return { object: "library", spaces: SPACES, packages: { agent, skill: [], integration: [] } };
    }
    if (path === "/api/packages/agents/{scope}/{name}") {
      return reporter({
        message: shown,
        manifest: manifest(shown),
        has_unarchived_changes: last !== undefined,
        home_space_id: "spc_a",
        home_writable: true,
        active: true,
        space_ids: ["spc_a"],
        read_space_ids: ["spc_a"],
      });
    }
    if (version) {
      return {
        id: 1,
        version: version === "latest" ? "1.0.0" : version,
        manifest: manifest((version === "latest" ? last : old)!),
        content: "Rapporte.",
        integrity: "sha256-x",
        artifact_size: 1,
        createdAt: "2026-11-01T00:00:00.000Z",
        dist_tags: [],
      };
    }
    return { object: "list", data: [] };
  };
  const said = spyOn(toast, "warning").mockReturnValue("");
  spies.push(
    said,
    spyOn(toast, "error").mockReturnValue(""),
    spyOn(client, "GET").mockImplementation((async (
      path: string,
      init: { params: { path?: { version?: string } } },
    ) => {
      asked.push(path);
      return { data: answer(path, init.params.path?.version), response: new Response() };
    }) as never),
  );
  const page = await mount(
    <TooltipProvider>
      <ShellFrameProvider>
        <HeaderSlotOutlet slot="actions" />
        <Routes>
          <Route path="/o/:org/packages/:scope/:name" element={<PackageSheetPage />} />
          <Route
            path="/o/:org/packages/:scope/:name/versions/:version"
            element={<PackageSheetPage />}
          />
        </Routes>
      </ShellFrameProvider>
    </TooltipProvider>,
    SPACES,
    `/o/acme/packages/${ID}${old === undefined ? "" : "/versions/0.9.0"}#files`,
  );
  const [menu] = page.propsOf(PackageActionsMenu);
  const leaves = menu!.sections!.find(({ group }) => group === "export")!.entries;
  asked.length = 0;
  said.mockClear();
  for (const { onSelect } of leaves) await act(async () => onSelect!());
  unmount();
  return { asked, said: said.mock.calls.map(([message]) => message) };
}

it("says, as it hands an agent over at once, that another platform may run it without the message it needs", async () => {
  expect(await exporting({ shown: NEEDED })).toEqual({
    asked: ["/api/packages/{scope}/{name}/{version}/download", "/api/agents/{scope}/{name}/bundle"],
    said: [WARNING, WARNING],
  });
});

it("says nothing of an agent that runs without one", async () => {
  for (const shown of [OFFERED, null]) {
    const { asked, said } = await exporting({ shown });
    expect(asked).toHaveLength(2);
    expect(said).toEqual([]);
  }
});

it("goes by the version that leaves, which the draft may be ahead of", async () => {
  expect((await exporting({ shown: NEEDED, last: null })).said).toEqual([]);
  expect((await exporting({ shown: null, last: NEEDED })).said).toHaveLength(2);
});

it("goes by the version open at its own address", async () => {
  expect((await exporting({ shown: null, last: null, old: NEEDED })).said).toHaveLength(2);
  expect((await exporting({ shown: NEEDED, last: NEEDED, old: null })).said).toEqual([]);
});
