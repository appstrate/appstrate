// SPDX-License-Identifier: Apache-2.0

/**
 * The skills table: when a run loads each skill (written to `skills_configuration`), the weight of
 * its `SKILL.md`, and the total loaded at start.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import type { QueryClient } from "@tanstack/react-query";
import i18n, { i18nReady } from "../../../i18n.ts";
import { $api } from "../../../api/client.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { memberSpaceClient, renderInSpace, testSpace } from "../../../test/space-context.ts";
import { ACROSS_SPACES, packageKeys } from "../../../lib/query-keys.ts";
import { DataTable, type DataColumn } from "../../data-table.tsx";
import { ResourceSection } from "../resource-section.tsx";
import { getResourceEntries, setResourceEntries } from "../utils.ts";
import type { ResourceEntry } from "../types.ts";

await i18nReady;
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const previousLanguage = i18n.language;
beforeAll(() => i18n.changeLanguage("en"));
afterAll(() => i18n.changeLanguage(previousLanguage));

const VERSION_PATH = "/api/packages/skills/{scope}/{name}/versions/{version}";
const PDF = "@acme/pdf";
const TONE = "@acme/tone";
const skill = (id: string, on_demand?: boolean): ResourceEntry => ({
  id,
  version: "^1.0.0",
  on_demand,
});

const weightKey = (id: string, spaceId = "spc_a") => {
  const [scope, name] = id.split("/") as [string, string];
  return $api.queryOptions("get", VERSION_PATH, {
    params: {
      header: { "X-Org-Id": "org_1", "X-Space-Id": spaceId },
      path: { scope, name, version: "^1.0.0" },
    },
  }).queryKey;
};

/** `listed`: the skill catalogue. `contents`: each skill's `SKILL.md`, once read. */
function seed(listed: string[], contents: Record<string, string | null> = {}): QueryClient {
  const qc = memberSpaceClient([testSpace("spc_a", ["skills:read"])]);
  qc.setQueryData(
    packageKeys.list("skills", "org_1", "spc_a"),
    listed.map((id) => ({ id })),
  );
  for (const [id, content] of Object.entries(contents)) qc.setQueryData(weightKey(id), { content });
  return qc;
}

const section = (entries: ResourceEntry[]) => (
  <ResourceSection
    type="skill"
    title="Skills"
    emptyLabel="—"
    selectedEntries={entries}
    onChange={() => {}}
    agentId="@acme/helper"
    homeSpaceId={null}
  />
);
const html = (entries: ResourceEntry[], queryClient: QueryClient) =>
  renderInSpace(section(entries), { queryClient, spanning: false });

/** The row's cells as text: name, version, loading, weight, actions. */
const cells = (markup: string, id: string) =>
  markup
    .split("<tr")
    .find((row) => row.includes(id))!
    .split("<td")
    .slice(1)
    .map((cell) => cell.slice(cell.indexOf(">") + 1).replace(/<[^>]*>/g, ""));

/** The skills whose version detail the section asked for, with the space it is read in. */
const weighed = (qc: QueryClient) =>
  qc
    .getQueryCache()
    .getAll()
    .filter((query) => query.queryKey[1] === VERSION_PATH)
    .map((query) => {
      const { params } = query.queryKey[2] as {
        params: { path: Record<string, string>; header: Record<string, string> };
      };
      const { scope, name, version } = params.path;
      return `${scope}/${name}@${version} in ${params.header["X-Space-Id"]}`;
    });

describe("the loading choice of a skill", () => {
  it("is on demand only when the manifest says so", () => {
    const markup = html([skill(PDF, true), skill(TONE)], seed([PDF, TONE]));
    expect(cells(markup, PDF)[2]).toContain("On demand");
    expect(cells(markup, TONE)[2]).toContain("At start");
  });

  it("writes and clears `on_demand` in the manifest", () => {
    const manifest: Record<string, unknown> = {
      dependencies: { skills: { [PDF]: "^1.0.0", [TONE]: "^1.0.0" } },
    };
    const choose = (id: string, choice: string) => {
      const walk = (node: ReactNode): void => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (!isValidElement<Record<string, unknown>>(node)) return;
        if (node.type !== DataTable) return walk(node.props.children as ReactNode);
        const { columns, rows } = node.props as {
          columns: DataColumn<ResourceEntry>[];
          rows: ResourceEntry[];
        };
        const select = columns
          .find((column) => column.id === "loading")!
          .cell(rows.find((row) => row.id === id)!) as ReactElement<{
          onValueChange: (value: string) => void;
        }>;
        select.props.onValueChange(choice);
      };
      const Probe = () => {
        walk(
          ResourceSection({
            ...section(getResourceEntries(manifest, "skills")).props,
            onChange: (update: (prev: ResourceEntry[]) => ResourceEntry[]) =>
              setResourceEntries(
                manifest,
                "skills",
                update(getResourceEntries(manifest, "skills")),
              ),
          }),
        );
        return null;
      };
      renderInSpace(<Probe />, { queryClient: seed([PDF, TONE]), spanning: false });
    };

    choose(PDF, "on_demand");
    expect(manifest).toEqual({
      dependencies: { skills: { [PDF]: "^1.0.0", [TONE]: "^1.0.0" } },
      skills_configuration: { [PDF]: { on_demand: true } },
    });
    choose(PDF, "at_start");
    expect(manifest).toEqual({
      dependencies: { skills: { [PDF]: "^1.0.0", [TONE]: "^1.0.0" } },
    });
  });

  it("is shown, in a native button the read-only editor's fieldset disables", () => {
    const markup = renderInSpace(<fieldset disabled>{section([skill(PDF, true)])}</fieldset>, {
      queryClient: seed([PDF]),
      spanning: false,
    });
    expect(markup).toMatch(new RegExp(`<button[^>]*aria-label="Loading of ${PDF}"`));
    expect(cells(markup, PDF)[2]).toContain("On demand");
  });
});

describe("the table too narrow for its columns", () => {
  it("keeps the skill's name and its menu in place", () => {
    const heads = html([skill(PDF)], seed([PDF])).match(/<th\b[^>]*>/g)!;
    const column = (head: string) => head.match(/data-column="(\w+)"/)![1];
    expect(heads.map(column)).toEqual(["name", "version", "loading", "weight", "actions"]);
    expect(heads.filter((head) => head.includes("sticky")).map(column)).toEqual([
      "name",
      "actions",
    ]);
  });
});

describe("a skill the catalogue does not return", () => {
  it("is flagged under its name when the catalogue is read", () => {
    const row = cells(html([skill(PDF), skill(TONE)], seed([PDF])), TONE);
    expect(row[0]).toContain(i18n.t("agents:editor.dependencyMissing"));
    expect(row[1]).toBe("");
  });

  it("shows its range, unflagged, under a line saying the catalogue is out of reach", () => {
    const markup = html([skill(PDF)], memberSpaceClient([testSpace("spc_a", [])]));
    expect(markup).toContain(i18n.t("agents:editor.catalogUnreadable"));
    expect(cells(markup, PDF).slice(0, 2)).toEqual([PDF, "^1.0.0"]);
  });
});

describe("the weight of a skill", () => {
  it("is the estimate of its SKILL.md, at the range the agent declares", () => {
    const qc = seed([PDF], { [PDF]: "x".repeat(7_350) });
    expect(cells(html([skill(PDF)], qc), PDF)[3]).toBe("~2.1K");
    expect(weighed(qc)).toEqual([`${PDF}@^1.0.0 in spc_a`]);
  });

  it("holds its place while it is read", () => {
    const markup = html([skill(PDF)], seed([PDF]));
    expect(cells(markup, PDF)[3]).toBe("");
    expect(markup).not.toContain("tokens");
  });

  it("is a dash when the version cannot be read", () => {
    const qc = seed([PDF]);
    qc.setDefaultOptions({ queries: { retryOnMount: false } });
    qc.getQueryCache()
      .build(qc, { queryKey: weightKey(PDF) })
      .setState({ status: "error", error: new Error("404") });
    const markup = html([skill(PDF)], qc);
    expect(cells(markup, PDF)[3]).toBe("—");
    expect(markup).toContain("At start: weight unknown");
  });

  it("asks nothing for a skill the catalogue does not list", () => {
    const qc = seed([PDF], { [PDF]: "x" });
    expect(cells(html([skill(PDF), skill(TONE)], qc), TONE)[3]).toBe("—");
    expect(weighed(qc)).toEqual([`${PDF}@^1.0.0 in spc_a`]);
  });

  it("is read in the skill's own space when the page spans spaces", () => {
    const qc = memberSpaceClient([testSpace("spc_b", ["skills:read"])]);
    qc.setQueryData(packageKeys.list("skills", "org_1", ACROSS_SPACES), [
      { id: PDF, space_ids: ["spc_b"] },
    ]);
    renderInSpace(section([skill(PDF)]), { queryClient: qc, spanning: true });
    expect(weighed(qc)).toEqual([`${PDF}@^1.0.0 in spc_b`]);
  });
});

describe("the total loaded at start", () => {
  const contents = { [PDF]: "x".repeat(7_350), [TONE]: "x".repeat(14_350) };

  it("adds the skills loaded at start, not those on demand", () => {
    const both = html([skill(PDF), skill(TONE)], seed([PDF, TONE], contents));
    expect(both).toContain("At start: ~6.2K tokens");
    const one = html([skill(PDF), skill(TONE, true)], seed([PDF, TONE], contents));
    expect(one).toContain("At start: ~2.1K tokens");
  });

  it("says how many weights it lacks", () => {
    const markup = html([skill(PDF), skill(TONE)], seed([PDF], contents));
    expect(markup).toContain("At start: ~2.1K tokens, plus 1 skill of unknown weight");
  });

  it("is absent when no skill is loaded at start", () => {
    expect(html([skill(PDF, true)], seed([PDF], contents))).not.toContain("At start:");
  });
});
