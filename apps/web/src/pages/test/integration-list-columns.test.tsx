// SPDX-License-Identifier: Apache-2.0

/**
 * The integration table: three columns, the name over what the integration is (its source, its
 * version, « indisponible ici » for a local server this instance cannot run, its spaces across
 * spaces), and the « Connexions » cell: a count once the caller's connections are known, nothing
 * while they are not, and « — » for an integration that binds no connection at all.
 */

import { describe, expect, it } from "bun:test";
import type { IntegrationIndexItem } from "@appstrate/shared-types";
import type { DataColumn } from "../../components/data-table.tsx";
import { render } from "../../test/render.tsx";
import { memberSpaceClient, renderInSpace, testSpace } from "../../test/space-context.ts";
import i18n, { i18nReady } from "../../i18n.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";
import settingsFr from "../../locales/fr/settings.json";
import { useIntegrationListColumns } from "../integration-list-columns.tsx";

const config = { features: { localIntegrations: true }, trustedOrigins: [] };
installFakeStorage({ __APP_CONFIG__: config });

await i18nReady;
await i18n.changeLanguage("fr");

type Row = IntegrationIndexItem;

function integration(id: string, authenticated: boolean, overrides: Partial<Row> = {}): Row {
  return {
    id,
    space_ids: ["spc_a"],
    source: "local",
    name: id,
    description: null,
    icon: null,
    keywords: [],
    version: "1.0.0",
    forked_from: null,
    created_by: null,
    createdAt: "2026-09-05T10:00:00Z",
    updatedAt: "2026-09-05T10:00:00Z",
    used_by_agents: 0,
    auto_installed: false,
    home_space_id: null,
    home_writable: false,
    home_deletable: false,
    home_shareable: false,
    source_kind: "remote",
    replaced_by: null,
    server: null,
    authenticated,
    ...overrides,
  };
}

function columnsOf(spanning: boolean, counter?: (sourceId: string) => number): DataColumn<Row>[] {
  let columns: DataColumn<Row>[] = [];
  function Harness() {
    columns = useIntegrationListColumns(counter, spanning);
    return null;
  }
  render(<Harness />);
  return columns;
}

/** The connections cell of `row`, rendered with `counts` as the caller's counts here. */
function connectionsCell(row: Row, counts?: ReadonlyMap<string, number>): string {
  const counter = counts && ((sourceId: string) => counts.get(sourceId) ?? 0);
  const column = columnsOf(false, counter).find(({ id }) => id === "connections");
  if (!column) throw new Error("no connections column");
  return render(<>{column.cell(row)}</>);
}

/** The name cell of `row`, the reader reaching Atelier, Studio and Coffre. */
function nameCell(row: Row, { spanning = false, localIntegrations = true } = {}): string {
  config.features.localIntegrations = localIntegrations;
  const column = columnsOf(spanning).find(({ id }) => id === "name");
  if (!column) throw new Error("no name column");
  return renderInSpace(<>{column.cell(row)}</>, {
    spanning,
    queryClient: memberSpaceClient(["spc_a", "spc_b", "spc_c"].map((id) => testSpace(id, []))),
  });
}

const NOT_REQUIRED = settingsFr["integrations.connectionNotRequired"];
const REMOTE = settingsFr["integrations.source.remote"];
const LOCAL = settingsFr["integrations.source.local"];
const UNAVAILABLE = settingsFr["integrations.source.localUnavailable"];
const UNAVAILABLE_HINT = settingsFr["integrations.source.localUnavailableHint"];

describe("the integration table's columns", () => {
  it("are the name, the origin and the connections, across spaces too", () => {
    for (const spanning of [false, true]) {
      expect(columnsOf(spanning).map(({ id }) => id)).toEqual(["name", "origin", "connections"]);
    }
  });

  it("load as the logo's tile over two lines", () => {
    const column = columnsOf(false).find(({ id }) => id === "name");
    const html = render(<>{column?.placeholder}</>);
    expect(html).toContain("size-7 rounded-md");
    expect(html.match(/<span[^>]*text-(sm|xs)/g)?.length).toBe(2);
  });
});

describe("the integration table's name cell", () => {
  it("says that another integration is recommended instead, naming it on hover", () => {
    const html = nameCell(integration("@acme/old", true, { replaced_by: "@acme/new" }));
    expect(html).toContain(">Remplacée<");
    expect(html).toContain('title="@acme/new est recommandée à la place"');
    expect(nameCell(integration("@acme/new", true))).not.toContain("Remplacée");
  });

  it("draws the name over its source and its version", () => {
    const html = nameCell(integration("@acme/linear", true));
    expect(html).toContain(">@acme/linear<");
    expect(html).toContain(`${REMOTE} · v1.0.0`);
  });

  it("names the source alone when the integration has no version", () => {
    const html = nameCell(integration("@acme/draft", true, { version: null }));
    expect(html).toContain(`>${REMOTE}<`);
    expect(html).not.toContain(" · v");
  });

  it("says « indisponible ici » for a local server only when the instance cannot run it", () => {
    const local = integration("@acme/local", true, { source_kind: "local" });
    const unavailable = nameCell(local, { localIntegrations: false });
    expect(unavailable).toContain(`${LOCAL} · v1.0.0`);
    expect(unavailable).toContain(UNAVAILABLE);
    // The explanation is screen-reader text beside the visible hint, which takes the focus.
    expect(unavailable).toContain(UNAVAILABLE_HINT);
    expect(unavailable).toContain('tabindex="0"');
    expect(nameCell(local, { localIntegrations: true })).not.toContain(UNAVAILABLE);
    const remote = integration("@acme/remote", true);
    expect(nameCell(remote, { localIntegrations: false })).not.toContain(UNAVAILABLE);
  });

  it("ends with the integration's spaces across spaces only", () => {
    const row = integration("@acme/shared", true, {
      source: "local",
      home_space_id: "spc_b",
      space_ids: ["spc_b", "spc_c"],
    });
    const across = nameCell(row, { spanning: true });
    expect(across).toContain(">Studio<");
    expect(across).toContain('aria-label="Actif aussi dans Coffre"');
    expect(nameCell(row)).not.toContain("Actif aussi dans");
  });
});

describe("the integration table's connections cell", () => {
  it("draws the count of an integration that binds connections, 0 included", () => {
    const counts = new Map([["@acme/linked", 2]]);
    expect(connectionsCell(integration("@acme/linked", true), counts)).toContain(">2<");
    expect(connectionsCell(integration("@acme/unlinked", true), counts)).toContain(">0<");
  });

  it("draws nothing while the caller's connections are unknown", () => {
    expect(connectionsCell(integration("@acme/linked", true))).toBe("");
  });

  it("draws « — » for an integration that binds no connection, known counts or not", () => {
    for (const counts of [new Map<string, number>(), undefined]) {
      const html = connectionsCell(integration("@acme/open", false), counts);
      expect(html).toContain("—");
      expect(html).toContain(NOT_REQUIRED);
      expect(html).not.toContain(">0<");
    }
  });
});
