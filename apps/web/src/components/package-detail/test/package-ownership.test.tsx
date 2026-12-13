// SPDX-License-Identifier: Apache-2.0

/**
 * The ownership notice depends on the package detail (source, origin, draft).
 * While that read is on its way its place is held by a skeleton, so the notice
 * does not pop in above the panel once `source` turns out to be « system ».
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { render } = await import("../../../test/render.tsx");
const { PackageOwnershipNotice } = await import("../package-ownership.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");

await i18nReady;
await i18n.changeLanguage("fr");

/** An owned fork of the skill `@acme/notes`, for a reader holding `permissions`. */
function forkOfSkill(permissions: string[]) {
  const queryClient = memberSpaceClient([testSpace("spc_a", permissions)]);
  return renderInSpace(
    <PackageOwnershipNotice type="skill" isOwned forkedFrom="@acme/notes" draftReadOnly={false} />,
    { spanning: false, queryClient, rest: "skills" },
  );
}

const notice = (props: { isOwned: boolean; pending?: boolean }) =>
  render(
    <PackageOwnershipNotice
      type="integration"
      forkedFrom={null}
      draftReadOnly={false}
      {...props}
    />,
  );

describe("PackageOwnershipNotice", () => {
  it("holds its place with a skeleton while the package detail loads", () => {
    expect(notice({ isOwned: true, pending: true })).toContain("animate-pulse");
  });

  it("draws nothing for an owned package once known", () => {
    expect(notice({ isOwned: true })).toBe("");
  });

  it("says a system package is read-only once known", () => {
    const html = notice({ isOwned: false });
    expect(html).toContain("en lecture seule");
    expect(html).not.toContain("animate-pulse");
  });

  it("links a fork's origin to its page where it opens for the reader", () => {
    expect(forkOfSkill(["skills:read"])).toContain('href="/o/acme/s/spc_a/skills/@acme/notes"');
  });

  it("names a fork's origin as plain text where its page does not open for the reader", () => {
    const html = forkOfSkill(["agents:read"]);
    expect(html).toContain("@acme/notes");
    expect(html).not.toContain("<a ");
  });
});
