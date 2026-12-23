// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's page opened on a connection request (`?connectScopes=<auth>&connectionRequest=<id>`,
 * a notification leads there), its reads answering after the first render: the dialog waits for them,
 * then opens on the request; the address is refused only on what they say.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act, useEffect, useState } from "react";
import { Route, Routes, useLocation } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { client } = await import("../../api/client.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { mountNode } = await import("../../test/mount-node.tsx");
const { testSpace } = await import("../../test/space-context.ts");
const { findElement } = await import("../../test/testid-walker.tsx");
const { ConnectScopesModal } =
  await import("../../components/integration-detail/connect-scopes-dialog.tsx");
const { ConnectionRequestNotice } =
  await import("../../components/integration-detail/connection-request-notice.tsx");
const { IntegrationDetailPage } = await import("../integration-detail.tsx");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["settings", "common", "agents"]);

const SEARCH = "?connectScopes=main&connectionRequest=r1";
const CONNECTS = ["integrations:read", "integrations:connect"];

const PACKAGE = {
  id: "@acme/notes",
  source: "local",
  name: "Notes",
  space_ids: ["spc_a"],
  read_space_ids: ["spc_a"],
  dependents: [],
};
const DETAIL = {
  active: true,
  display_name: "Notes",
  organization: {},
  tool_catalog: [],
  manifest: {
    auths: {
      main: { type: "oauth2", scope_catalog: [{ value: "send", label: "Envoyer" }] },
    },
  },
  auths: [
    { auth_key: "main", type: "oauth2", client_auto_provisioned: true, has_oauth_client: true },
  ],
};
const REQUEST = {
  id: "r1",
  integration_package_id: "@acme/notes",
  auth_key: "main",
  scope_set: { id: "s1", name: "Envoi" },
  message: null,
  created_by_name: "Alice",
  createdAt: "2026-12-01T10:00:00Z",
  recipients: [],
};

let get: ReturnType<typeof spyOn>;
let refused: ReturnType<typeof spyOn>;
let unmount = () => {};
/** The reads held back, by the end of their path, until `answer` lets them go. */
let held: Map<string, () => void>;
let spaces: readonly unknown[];
const slugs = orgSlugStore.getState();
beforeAll(() => orgSlugStore.setState({ ids: { acme: "org_1" } }));
afterAll(() => orgSlugStore.setState(slugs, true));
beforeEach(() => {
  held = new Map();
  spaces = [testSpace("spc_a", CONNECTS)];
  refused = spyOn(toast, "error").mockReturnValue("toast");
  get = spyOn(client, "GET").mockImplementation((async (path: string) => {
    const list = (data: readonly unknown[]) => ({ object: "list", data, hasMore: false });
    const answers: Record<string, unknown> = {
      "/api/packages/integrations/{scope}/{name}": PACKAGE,
      "/api/integrations/{packageId}": DETAIL,
      "/api/connection-requests/received": list([REQUEST]),
      "/api/spaces": list(spaces),
    };
    if (["/api/integrations/{packageId}", "/api/spaces"].includes(path)) {
      await new Promise<void>((resolve) => held.set(path, resolve));
    }
    return { data: answers[path] ?? list([]), response: new Response() };
  }) as never);
});
afterEach(() => {
  unmount();
  unmount = () => {};
  get.mockRestore();
  refused.mockRestore();
});

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
/** However many turns a slow runner takes; bounded, so that the assertion after it says what never came. */
async function until(happened: () => boolean) {
  for (let i = 0; i < 200 && !happened(); i++) await settle();
}

/** The page has asked for `path` and waits for it. */
async function asked(path: string) {
  await until(() => held.has(path));
  expect([...held.keys()]).toContain(path);
}
async function answer(path: string) {
  await asked(path);
  await act(async () => held.get(path)!());
}

/** The dialog reads the request and its permission set in turn, once open. */
async function shows(page: { text: () => string }, sentence: string) {
  await until(() => page.text().includes(sentence));
  expect(page.text()).toContain(sentence);
}

/** Nothing refused, the address kept, while the page waits for `path`. */
async function waitsFor(page: { address: () => string }, path: string, search = SEARCH) {
  await asked(path);
  expect(refused).not.toHaveBeenCalled();
  expect(page.address()).toBe(search);
}

/** Refused once: the address it leaves names no dialog to refuse again, or to open. */
async function refuses(page: { address: () => string; text: () => string }) {
  await until(() => page.address() === "");
  expect(page.address()).toBe("");
  expect(refused).toHaveBeenCalledTimes(1);
  expect(page.text()).toBe("");
}

/** The open dialog's request: its chrome is a portal and its form's boxes ask for a real document. */
function DialogRequest(props: Parameters<typeof ConnectScopesModal>[0]) {
  return findElement(ConnectScopesModal(props), ({ type }) => type === ConnectionRequestNotice);
}

/** The page at `search`; `spacesKnown: false`: the reader's rights are read with the rest. */
async function open(search = SEARCH, { spacesKnown = true } = {}) {
  let address = "";
  function Page() {
    const { search } = useLocation();
    useEffect(() => {
      address = search;
    }, [search]);
    // The page's own reads and its dialog; the rest of it is drawn elsewhere.
    const dialog = findElement<Parameters<typeof ConnectScopesModal>[0]>(
      IntegrationDetailPage(),
      ({ type }) => type === ConnectScopesModal,
    );
    return dialog ? <DialogRequest {...dialog.props} /> : null;
  }
  function App() {
    const queryClient = useQueryClient();
    useState(() => {
      if (!spacesKnown) queryClient.removeQueries({ queryKey: ["get", "/api/spaces"] });
    });
    return (
      <Routes>
        <Route path="/o/:org/s/:space/integrations/:scope/:name" element={<Page />} />
      </Routes>
    );
  }
  const page = await mountNode(
    container(),
    <App />,
    spaces,
    `/o/acme/s/spc_a/integrations/@acme/notes${search}#connections`,
  );
  unmount = page.unmount;
  return { ...page, address: () => address };
}

describe("an integration's page opened on a connection request", () => {
  it("opens the dialog on it once the integration is read, the address kept", async () => {
    const page = await open();
    await waitsFor(page, "/api/integrations/{packageId}");
    await answer("/api/integrations/{packageId}");
    await shows(page, "Alice vous demande de connecter cette intégration");
    expect(page.address()).toBe(SEARCH);
    expect(refused).not.toHaveBeenCalled();
  });

  it("waits for the reader's rights as well", async () => {
    const page = await open(SEARCH, { spacesKnown: false });
    await waitsFor(page, "/api/spaces");
    await answer("/api/spaces");
    await waitsFor(page, "/api/integrations/{packageId}");
    await answer("/api/integrations/{packageId}");
    await shows(page, "Alice vous demande de connecter cette intégration");
    expect(page.address()).toBe(SEARCH);
    expect(refused).not.toHaveBeenCalled();
  });

  it("refuses a method the integration does not have", async () => {
    const other = "?connectScopes=other&connectionRequest=r1";
    const page = await open(other);
    await waitsFor(page, "/api/integrations/{packageId}", other);
    await answer("/api/integrations/{packageId}");
    await refuses(page);
  });

  it("refuses a reader who may not connect", async () => {
    spaces = [testSpace("spc_a", ["integrations:read"])];
    const page = await open();
    await waitsFor(page, "/api/integrations/{packageId}");
    await answer("/api/integrations/{packageId}");
    await refuses(page);
  });
});
