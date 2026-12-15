// SPDX-License-Identifier: Apache-2.0

/**
 * A Studio package page's line opens with the package's id. For a reader the sheet opens for
 * (`spaces:read`, the catalogue's floor, and a library row) the id is a chip linking to the sheet,
 * the copy button beside it; for no one else is there a link. « dans » is drawn only when spaces
 * follow the id, and a page with no package keeps its line as it was.
 */
import { describe, expect, it } from "bun:test";
import type { ReactNode } from "react";
import i18n, { i18nReady } from "../../i18n.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });
await i18nReady;
await i18n.changeLanguage("fr");

const { DetailBarId, DetailBarLine } = await import("../detail-bar.tsx");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { libraryItem } = await import("../../test/library-item.ts");

const ID = "@acme/reporter";
const SPACES = <span data-testid="spaces">Ventes</span>;

/** `listed`: the library lists the agent for the reader, as it does where they hold `agents:read` and `spaces:read`. */
function renderWith(
  permissions: string[],
  {
    listed = true,
    line = <DetailBarLine id={<DetailBarId id={ID} />} />,
  }: { listed?: boolean; line?: ReactNode } = {},
) {
  const queryClient = memberSpaceClient([testSpace("spc_a", permissions)]);
  queryClient.setQueryData(
    ["get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } }],
    {
      spaces: [],
      packages: {
        agent: listed ? [libraryItem({ id: ID, type: "agent" })] : [],
        skill: [],
        integration: [],
      },
    },
  );
  return renderInSpace(<>{line}</>, { spanning: false, queryClient });
}

const READER = ["agents:read", "spaces:read"];

describe("DetailBarId", () => {
  it("makes the id a chip linking to the sheet, named for where it goes and which package", () => {
    const html = renderWith(READER);
    const link = html.match(/<a [^>]*>.*?<\/a>/)?.[0] ?? "";
    expect(link).toContain('href="/o/acme/packages/@acme/reporter"');
    expect(link).toContain(
      `aria-label="${i18n.t("detail.viewInCatalogueOf", { ns: "common", id: ID })}"`,
    );
    expect(link).toContain(`>${ID}</code>`);
    // The copy button is the chip's sibling, never inside the link.
    expect(link).not.toContain("<button");
    expect(html.indexOf("<button")).toBeGreaterThan(html.indexOf("</a>"));
  });

  it("gives way first on a short line, cut down to its icons and never past them", () => {
    const link = renderWith(READER).match(/<a [^>]*>/)?.[0] ?? "";
    // The highest shrink factor of the line: the id is cut before the spaces or the owner.
    expect(link).toContain("shrink-[1000]");
    // A grid whose id column alone shrinks: the chip keeps its icons in its box.
    expect(link).toContain("inline-grid");
    expect(link).toContain("grid-cols-[auto_minmax(0,max-content)_auto]");
    expect(link).not.toContain("min-w-0");
    const text = renderWith(["agents:read"]).match(/<code [^>]*>/)?.[0] ?? "";
    expect(text).toContain("shrink-[1000]");
    expect(text).toContain("truncate");
  });

  it("draws the id as text, with its copy button, when the sheet would refuse the reader", () => {
    const html = renderWith(["agents:read"]);
    expect(html).not.toContain("<a ");
    expect(html).toContain(`>${ID}</code>`);
    expect(html).toContain("<button");
  });

  it("draws no link to a package the library does not list for the reader, whatever the route grants", () => {
    // A runner that holds `spaces:read` through a custom role: `agents:run` shows the agent in the
    // Studio, but the library lists a package only where `agents:read` holds.
    const html = renderWith(["agents:run", "spaces:read"], { listed: false });
    expect(html).not.toContain("<a ");
    expect(html).toContain(ID);
  });
});

describe("DetailBarLine", () => {
  const dans = () => i18n.t("detail.in", { ns: "common" });

  it("puts « dans » and the spaces after the id, then the other meta", () => {
    const html = renderWith(READER, {
      line: (
        <DetailBarLine id={<DetailBarId id={ID} />} spaces={SPACES} meta={<span>origine</span>} />
      ),
    });
    const at = (s: string) => html.indexOf(s);
    expect(at(">dans<")).toBeGreaterThan(at("</a>"));
    expect(at('data-testid="spaces"')).toBeGreaterThan(at(`>${dans()}<`));
    expect(at("origine")).toBeGreaterThan(at('data-testid="spaces"'));
  });

  it("draws no « dans » when no space follows the id", () => {
    const html = renderWith(READER, { line: <DetailBarLine id={<DetailBarId id={ID} />} /> });
    expect(html).not.toContain(`>${dans()}<`);
  });

  it("keeps a page with no package as it was: its spaces, a dot, its meta", () => {
    const html = renderWith(READER, {
      line: <DetailBarLine spaces={SPACES} meta={<span>méta</span>} />,
    });
    expect(html).not.toContain(`>${dans()}<`);
    expect(html).not.toContain("<code");
    expect(html).toMatch(
      /data-testid="spaces".*<span aria-hidden="true">·<\/span><span>méta<\/span>/,
    );
  });
});
