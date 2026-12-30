// SPDX-License-Identifier: Apache-2.0

/** What the publish dialog tells its author before they publish, read off what its frame holds. */

import { expect, it } from "bun:test";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { inAcme } from "../../test/mount-node.tsx";
import { render } from "../../test/render.tsx";
import { CreateVersionModal } from "../create-version-modal.tsx";
import { FormModal } from "../form-modal.tsx";

const { mount } = inAcme(installPlainDocument());

const WARNING =
  "Cet agent a besoin d'un message pour fonctionner. Une plateforme qui ne prend pas en charge les messages Appstrate pourrait l'exécuter sans demande.";

it("warns that another platform may run an agent whose message is required without one", async () => {
  const said = async (messageRequired: boolean) => {
    const page = await mount(
      <CreateVersionModal
        type="agent"
        packageId="@acme/writer"
        onClose={() => {}}
        messageRequired={messageRequired}
      />,
      [],
    );
    return render(<>{page.propsOf(FormModal)[0]!.children}</>);
  };
  expect(await said(true)).toContain(WARNING);
  expect(await said(false)).not.toContain(WARNING);
});
