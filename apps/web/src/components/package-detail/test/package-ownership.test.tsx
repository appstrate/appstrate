// SPDX-License-Identifier: Apache-2.0

/**
 * The ownership notice names a fork's origin, linked where it opens for the reader, and says a
 * working copy that is not theirs; an ordinary package draws nothing.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { PackageOwnershipNotice } = await import("../package-ownership.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");

await i18nReady;
await i18n.changeLanguage("fr");

/** A fork of the skill `@acme/notes`, for a reader holding `permissions`. */
function forkOfSkill(permissions: string[]) {
  const queryClient = memberSpaceClient([testSpace("spc_a", permissions)]);
  return renderInSpace(
    <PackageOwnershipNotice type="skill" forkedFrom="@acme/notes" draftReadOnly={false} />,
    { spanning: false, queryClient, rest: "skills" },
  );
}

describe("PackageOwnershipNotice", () => {
  it("links a fork's origin to its page where it opens for the reader", () => {
    expect(forkOfSkill(["skills:read"])).toContain('href="/o/acme/s/spc_a/skills/@acme/notes"');
  });

  it("names a fork's origin as plain text where its page does not open for the reader", () => {
    const html = forkOfSkill(["agents:read"]);
    expect(html).toContain("@acme/notes");
    expect(html).not.toContain("<a ");
  });
});
