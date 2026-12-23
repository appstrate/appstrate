// SPDX-License-Identifier: Apache-2.0

/**
 * The unsaved-changes guard over a form that stays mounted while the address changes space (a
 * route parameter). Mounted for real, over the DOM globals of `plain-document.ts`.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, useParams } from "react-router";
import { RouterProvider } from "react-router/dom";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { useSettingDraft } from "../use-setting-draft.ts";
import {
  requestPersonaChange,
  UnsavedChangesGuard,
  useUnsavedChanges,
  type UnsavedBlocker,
} from "../use-unsaved-changes.ts";

const container = installPlainDocument();

const STORED: Record<string, string> = { a: "host of a", b: "host of b" };

interface Form {
  space: string;
  draft: ReturnType<typeof useSettingDraft<string>>;
  blocker: UnsavedBlocker;
}

let unmount = () => {};
afterEach(() => unmount());

/** The settings page of space `a`, then of space `b`: the history a switch leaves. */
async function openSpaceB() {
  Object.assign(window, {
    location: { origin: "http://localhost" },
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  let form: Form | null = null;
  function SpaceForm() {
    const { space = "" } = useParams();
    const draft = useSettingDraft(STORED[space]!);
    const { blocker } = useUnsavedChanges(draft.dirty, draft.reset);
    form = { space, draft, blocker };
    return null;
  }
  const router = createMemoryRouter(
    [
      {
        path: "/s/:space",
        element: (
          <>
            <UnsavedChangesGuard />
            <SpaceForm />
          </>
        ),
      },
    ],
    { initialEntries: ["/s/a", "/s/b"] },
  );
  const root = createRoot(container());
  await act(async () => root.render(<RouterProvider router={router} />));
  unmount = () => act(() => root.unmount());
  return {
    form: () => form!,
    edit: (value: string) => act(async () => form!.draft.set(value)),
    go: (to: string | number) =>
      act(async () => {
        await (typeof to === "number" ? router.navigate(to) : router.navigate(to));
      }),
    /** Lets a history move, answered outside the router's promise, settle. */
    act: (run: () => void) =>
      act(async () => {
        run();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }),
  };
}

describe("useUnsavedChanges", () => {
  it("drops the draft of the space left by browser Back, and guards the form again", async () => {
    const page = await openSpaceB();
    await page.edit("typed in b");
    await page.go(-1);
    expect(page.form().space).toBe("b");
    expect(page.form().blocker.state).toBe("blocked");

    await page.act(() => page.form().blocker.discard());
    expect(page.form().space).toBe("a");
    expect(page.form().draft.value).toBe("host of a");
    expect(page.form().draft.dirty).toBe(false);

    await page.edit("typed in a");
    await page.go("/s/b");
    expect(page.form().space).toBe("a");
    expect(page.form().blocker.state).toBe("blocked");
  });

  it("keeps the draft and the address when the leave is cancelled", async () => {
    const page = await openSpaceB();
    await page.edit("typed in b");
    await page.go(-1);
    await page.act(() => page.form().blocker.reset());
    expect(page.form().space).toBe("b");
    expect(page.form().draft.value).toBe("typed in b");
    expect(page.form().blocker.state).toBe("unblocked");
  });

  it("asks nothing for a navigation to the address already open", async () => {
    const page = await openSpaceB();
    await page.edit("typed in b");
    await page.go("/s/b");
    expect(page.form().blocker.state).toBe("unblocked");
    expect(page.form().draft.value).toBe("typed in b");
  });

  it("asks before a change of persona, which no navigation announces", async () => {
    const page = await openSpaceB();
    await page.edit("typed in b");
    let changes = 0;
    await page.act(() => requestPersonaChange(() => changes++));
    expect(changes).toBe(0);
    expect(page.form().blocker.state).toBe("blocked");
    await page.act(() => page.form().blocker.discard());
    expect(changes).toBe(1);
    expect(page.form().draft.value).toBe("host of b");
  });

  it("leaves a saved draft as the save left it", async () => {
    const page = await openSpaceB();
    await page.edit("saved in b");
    await page.act(() => requestPersonaChange(() => {}));
    const { blocker, draft } = page.form();
    await page.act(() => {
      draft.accept("saved in b");
      blocker.proceed();
    });
    expect(page.form().draft.value).toBe("saved in b");
    expect(page.form().draft.dirty).toBe(false);
  });
});
