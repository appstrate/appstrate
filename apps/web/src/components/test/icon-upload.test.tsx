// SPDX-License-Identifier: Apache-2.0

/** The image a person chooses for an icon: what the file picker offers, and what its answer changes. */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { ReactNode } from "react";
import { installComposerDocument } from "../../../../../packages/ui/test/composer-document.ts";
import {
  installPlainDocument,
  type Drawn,
} from "../../../../../packages/ui/test/plain-document.ts";
import i18n, { i18nReady } from "../../i18n.ts";
import { ICON_SOURCE_TYPES } from "../../lib/icon-image.ts";
import { inAcme } from "../../test/mount-node.tsx";
import { AppearancePicker } from "../appearance-picker.tsx";
import { IntegrationIconField } from "../integration-editor/integration-icon-field.tsx";

const { mount } = inAcme(installPlainDocument());
const { picker, choose } = installComposerDocument();
await i18nReady;
await i18n.changeLanguage("fr");

const LOGO = new File(["x"], "logo.png", { type: "image/png" });
const ICON = "data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==";
const webp = await (await fetch(ICON)).blob();

/** The browser reads an image once this settles, and encodes any as `ICON`. */
let reading: Promise<void> | undefined;
beforeAll(() => {
  const create = document.createElement;
  document.createElement = (tag: string) =>
    Object.assign(create(tag) as Drawn, {
      getContext: () => ({ drawImage() {} }),
      toBlob: (take: BlobCallback) => take(webp),
    });
  globalThis.createImageBitmap = async () => {
    await reading;
    return { width: 1, height: 1, close() {} };
  };
});
afterAll(() => Reflect.deleteProperty(globalThis, "createImageBitmap"));

type Field = (change: (icon: unknown) => void) => ReactNode;
const ORGANIZATION: [string, Field] = [
  "Importer une image",
  (change) => (
    <AppearancePicker
      value={{ icon: null, color: null }}
      onChange={({ icon }) => change(icon)}
      allow={["image"]}
      seed="org_1"
      label="Acme"
    />
  ),
];
const INTEGRATION: [string, Field] = [
  "Choisir une image",
  (change) => <IntegrationIconField icon={undefined} onChange={change} />,
];

/** The field open: what its button does, what it says, and the icons it gave. */
async function open([label, field]: [string, Field]) {
  const icons: unknown[] = [];
  const page = await mount(
    field((icon) => void icons.push(icon)),
    [],
  );
  const press = () => page.press(label);
  return {
    ...page,
    icons,
    press,
    button: () => page.buttons().find(({ textContent }) => textContent === label)!.attributes,
    refusal: () =>
      page.elements().find(({ attributes }) => attributes.get("role") === "alert")?.textContent,
    /**
     * Answers the file picker it opens, as that one was: empty, since a browser says nothing of a file
     * its input already holds.
     */
    pick: async (...files: File[]) => {
      await press();
      const { accept, multiple, files: held } = picker()!;
      await choose(...files);
      await page.settle();
      return { accept, multiple, held };
    },
  };
}

describe.each([ORGANIZATION, INTEGRATION])("« %s »", (...given) => {
  it("takes one image, and the same one again", async () => {
    const { pick, icons } = await open(given);
    const offered = { accept: ICON_SOURCE_TYPES, multiple: false, held: undefined };
    expect(await pick(LOGO)).toEqual(offered);
    expect(icons).toEqual([ICON]);
    expect(await pick(LOGO)).toEqual(offered);
    expect(icons).toEqual([ICON, ICON]);
  });

  it("says why it refuses a file until another is chosen", async () => {
    const { pick, press, icons, refusal } = await open(given);
    await pick(new File(["x"], "logo.svg", { type: "image/svg+xml" }));
    const why =
      "Ce format d’image n’est pas pris en charge. Utilisez une image PNG, JPEG, WebP ou GIF.";
    expect(refusal()).toBe(why);
    await pick();
    await press();
    picker()!.oncancel!(new Event("cancel"));
    expect([refusal(), icons]).toEqual([why, []]);
    await pick(LOGO);
    expect([refusal(), icons]).toEqual([undefined, [ICON]]);
  });
});

it("opens no file picker while an image is encoded, its button kept for the focus", async () => {
  const { pick, press, settle, button, icons } = await open(ORGANIZATION);
  const read = Promise.withResolvers<void>();
  reading = read.promise;
  await pick(LOGO);
  expect([button().get("aria-busy"), button().has("disabled")]).toEqual(["true", false]);
  await press();
  expect(picker()).toBeUndefined();
  read.resolve();
  await settle();
  expect([button().get("aria-busy"), icons]).toEqual(["false", [ICON]]);
  await pick(LOGO);
  expect(icons).toEqual([ICON, ICON]);
});
