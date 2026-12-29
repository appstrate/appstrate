// SPDX-License-Identifier: Apache-2.0

import { act, type ReactNode } from "react";
import { within, type inAcme } from "./mount-node.tsx";
import { inPanel } from "./panel-frame.tsx";

/** What a side panel holds, mounted by `mount` (`inAcme`): the page on top alone, as its reader sees it. */
export async function mountPanel(
  mount: ReturnType<typeof inAcme>["mount"],
  node: ReactNode,
  spaces: readonly unknown[],
) {
  const mounted = await mount(inPanel(node), spaces);
  const { settle } = mounted;
  const drawn = within(() => {
    // What is under the page on top stays drawn, hidden.
    const layers = mounted
      .elements()
      .find(({ attributes }) => attributes.get("class")?.startsWith("isolate flex"));
    return (layers?.lastChild ?? mounted.root) as HTMLElement;
  });
  const settled =
    (work: (value: string) => Promise<void>) =>
    async (value: string): Promise<void> => {
      await work(value);
      await settle();
    };
  return {
    ...mounted,
    ...drawn,
    press: settled(drawn.press),
    follow: settled(drawn.follow),
    /** Types in the search field, and lets it pause. */
    search: settled(async (value) => {
      await drawn.type(value);
      await act(() => Bun.sleep(320));
    }),
  };
}
