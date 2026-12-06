// SPDX-License-Identifier: Apache-2.0

/**
 * The personal spaces' audience of « Accès »: three choices read as one radio group described by
 * the chosen audience's line, and an audience that cannot serve is disabled with its reason.
 */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { AudiencePersonalSpaces } from "../audience-personal-spaces.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const settingsFr = (await import("../../../locales/fr/settings.json")).default;

/** The opening tag of the element carrying `testId`. */
function tagOf(html: string, testId: string): string {
  const at = html.indexOf(`data-testid="${testId}"`);
  return html.slice(html.lastIndexOf("<", at), html.indexOf(">", at) + 1);
}

describe("AudiencePersonalSpaces", () => {
  it("offers the three audiences as one radio group described by the chosen one's line", () => {
    const html = render(<AudiencePersonalSpaces value="admins" onValueChange={() => {}} />);
    expect(html).toContain(settingsFr["audience.personal.title"]);
    for (const choice of ["none", "admins", "all"] as const) {
      expect(html).toContain(settingsFr[`audience.personal.${choice}.label`]);
    }
    expect(html).toContain(settingsFr["audience.personal.admins.help"]);
    expect(html).not.toContain(settingsFr["audience.personal.all.help"]);
    const group = /<[^>]*role="radiogroup"[^>]*>/.exec(html)?.[0] ?? "";
    const helpId = /aria-describedby="([^"]+)"/.exec(group)?.[1];
    expect(html.slice(html.indexOf(`id="${helpId}"`))).toContain(
      settingsFr["audience.personal.admins.help"],
    );
    expect(tagOf(html, "audience-personal-admins")).toContain('aria-checked="true"');
    expect(tagOf(html, "audience-personal-all")).toContain('aria-checked="false"');
    expect(tagOf(html, "audience-personal-all")).toContain('role="radio"');
    expect(html).not.toContain("aria-pressed");
  });

  it("disables an audience that cannot serve, and says why", () => {
    const reason = settingsFr["audience.personal.activationNeedsOffer"];
    const html = render(
      <AudiencePersonalSpaces value="admins" onValueChange={() => {}} noneRefusal={reason} />,
    );
    expect(html).toContain(reason);
    const none = tagOf(html, "audience-personal-none");
    expect(none).toContain("disabled");
    // The reason describes the choice it disables.
    const reasonId = /aria-describedby="([^"]+)"/.exec(none)?.[1];
    expect(html).toContain(`id="${reasonId}"`);
    expect(html.slice(html.indexOf(`id="${reasonId}"`))).toContain(reason);
  });
});
