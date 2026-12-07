// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { AudiencePersonalSpaces } from "../audience-personal-spaces.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const settingsFr = (await import("../../../locales/fr/settings.json")).default;
const reason = settingsFr["audience.personal.activationNeedsOffer"];
const help = (choice: string) =>
  settingsFr[`audience.personal.${choice}.help` as "audience.personal.all.help"];

/** The opening tag of the element carrying `testId`, or matching `pattern`. */
const tagOf = (html: string, pattern: string) =>
  new RegExp(`<[^>]*${pattern}[^>]*>`).exec(html)?.[0] ?? "";
/** The text following the element that the tag's `aria-describedby` names. */
function describedBy(html: string, tag: string): string {
  const id = /aria-describedby="([^"]+)"/.exec(tag)?.[1];
  return html.slice(html.indexOf(`id="${id}"`));
}

describe("AudiencePersonalSpaces", () => {
  it("offers the three audiences as one radio group described by the chosen one's line", () => {
    const html = render(
      <AudiencePersonalSpaces type="agent" value="admins" onValueChange={() => {}} />,
    );
    for (const key of ["title", "none.label", "admins.label", "all.label"]) {
      expect(html).toContain(settingsFr[`audience.personal.${key}` as "audience.personal.title"]);
    }
    expect(html).toContain(help("admins"));
    expect(html).not.toContain(help("all"));
    expect(describedBy(html, tagOf(html, 'role="radiogroup"'))).toContain(help("admins"));
    expect(tagOf(html, 'data-testid="audience-personal-admins"')).toContain('aria-checked="true"');
    const all = tagOf(html, 'data-testid="audience-personal-all"');
    expect(all).toContain('aria-checked="false"');
    expect(all).toContain('role="radio"');
    expect(html).not.toContain("aria-pressed");
  });

  it("disables an audience that cannot serve, and says why", () => {
    const html = render(
      <AudiencePersonalSpaces
        type="agent"
        value="admins"
        onValueChange={() => {}}
        noneRefusal={reason}
      />,
    );
    const none = tagOf(html, 'data-testid="audience-personal-none"');
    expect(none).toContain("disabled");
    expect(describedBy(html, none)).toContain(reason);
  });
});
