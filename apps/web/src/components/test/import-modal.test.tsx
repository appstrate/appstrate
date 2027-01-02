// SPDX-License-Identifier: Apache-2.0

/** The archive an import is made from: what is refused, and in which words. */

import { expect, it } from "bun:test";
import {
  dropOn,
  fire,
  installComposerDocument,
} from "../../../../../packages/ui/test/composer-document.ts";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
const composer = installComposerDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { dialogForm } = await import("../../test/dialog-form.tsx");
const { inAcme } = await import("../../test/mount-node.tsx");
const { testSpace } = await import("../../test/space-context.ts");
const { FormModal } = await import("../form-modal.tsx");
const { ImportModal } = await import("../import-modal.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const { mount } = inAcme(container);
const SPACES = [testSpace("spc_a", ["agents:write"])];
const archive = (name: string, size = 1) =>
  Object.defineProperty(new File(["x"], name), "size", { value: size });

/** The dialog, its zone, and what it says of a file. */
async function importing() {
  const page = await mount(<ImportModal spaces={SPACES as never} onClose={() => {}} />, SPACES);
  const form = await dialogForm(page, mount, SPACES);
  const zone = () =>
    form.elements().find(({ attributes }) => attributes.get("class")?.includes("border-dashed"))!;
  const said = async () => {
    await form.settle();
    return { error: page.propsOf(FormModal)[0]!.error, launches: form.launches() };
  };
  return { ...form, zone, said };
}

it("takes an archive, chosen or dropped, and says what refuses another file", async () => {
  const { zone, said, text } = await importing();
  const choose = async (file: File) => {
    await fire(zone(), "onClick");
    await composer.choose(file);
    return said();
  };
  expect(await choose(archive("agent.pdf"))).toEqual({
    error: "Formats acceptés : .afps, .afps-bundle, .zip",
    launches: false,
  });
  expect(await choose(archive("agent.afps", 10 * 1024 * 1024 + 1))).toEqual({
    error: "Trop volumineux : 10 Mo maximum",
    launches: false,
  });
  expect(await choose(archive("agent.AFPS", 10 * 1024 * 1024))).toEqual({
    error: "",
    launches: true,
  });
  expect(text()).toContain("agent.AFPS");
  await dropOn(zone(), archive("autre.afps-bundle"));
  expect(await said()).toEqual({ error: "", launches: true });
  expect(text()).toContain("autre.afps-bundle");
});

it("takes none while an address is written", async () => {
  const { zone, said, type, text } = await importing();
  await type("https://github.com/acme/agent", "import-url");
  await fire(zone(), "onClick");
  expect(composer.picker()).toBeUndefined();
  expect(await dropOn(zone(), archive("agent.afps"))).toEqual({ prevented: true, effect: "none" });
  await said();
  expect(text()).not.toContain("agent.afps");
});
