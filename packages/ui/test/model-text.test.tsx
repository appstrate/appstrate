// SPDX-License-Identifier: Apache-2.0

/** A text the model writes, typed as it comes: what each frame draws, on a clock the test moves. */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ModelText } from "../src/transcript/model-text.tsx";
import { TranscriptMarkdownContext } from "../src/transcript/transcript-markdown.ts";
import { installPlainDocument } from "./plain-document.ts";

const container = installPlainDocument();
const FRAME_MS = 16;

let now = 0;
let next: (() => void) | null = null;
let still = false;
let root: Root;
let at: HTMLElement;
let spies: { mockRestore: () => void }[] = [];

beforeEach(() => {
  [now, next, still] = [1000, null, false];
  spies = [
    spyOn(performance, "now").mockImplementation(() => now),
    spyOn(window, "matchMedia").mockImplementation(() => ({ matches: still }) as never),
    spyOn(globalThis, "requestAnimationFrame").mockImplementation((run) => {
      next = run as () => void;
      return 1;
    }),
    spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {
      next = null;
    }),
  ];
  at = container();
  root = createRoot(at);
});
afterEach(async () => {
  await act(async () => root.unmount());
  for (const spy of spies) spy.mockRestore();
});

const draw = (text: string) => act(async () => root.render(<ModelText text={text} />));
const shown = () => at.textContent ?? "";
/** Lets one frame pass, `ms` after the last; `false` once none is asked for. */
async function frame(ms = FRAME_MS) {
  const run = next;
  if (!run) return false;
  next = null;
  now += ms;
  await act(async () => run());
  return true;
}
/** Every state drawn until the typing rests. */
async function untilRest() {
  const states: string[] = [];
  while (await frame()) states.push(shown());
  return states;
}

const words = (count: number) => "mot ".repeat(count);

describe("ModelText", () => {
  it("draws at once what is there at first, and asks for no frame", async () => {
    await draw(words(500));
    expect(shown()).toBe(words(500));
    expect(next).toBeNull();
  });

  it("types what the text grows by, a few characters a frame, and rests on its last", async () => {
    await draw("Bon");
    const text = "Bonjour, voici le résultat.";
    await draw(text);
    expect(shown()).toBe("Bon");
    const states = await untilRest();
    expect(states.at(-1)).toBe(text);
    const steps = states.map((state, index) => state.length - (states[index - 1] ?? "Bon").length);
    expect(Math.max(...steps)).toBeLessThanOrEqual(3);
    for (const state of states) expect(text.startsWith(state)).toBe(true);
  });

  it("draws on every frame a text that comes in packets, never waiting on the next one", async () => {
    // 300 characters a second, ten packets a second.
    await draw(words(8));
    let idle = 0;
    for (let packet = 2; packet <= 20; packet++) {
      await draw(words(8 * packet));
      for (let sinceLast = 0; sinceLast < 100; sinceLast += FRAME_MS) {
        const before = shown();
        await frame();
        if (packet > 3 && shown() === before) idle += 1;
      }
    }
    expect(idle).toBe(0);
    // It trails by what 150 ms bring, and lands soon after the last packet.
    expect(words(160).length - shown().length).toBeLessThan(60);
    expect((await untilRest()).length).toBeLessThan(40);
    expect(shown()).toBe(words(160));
  });

  it("catches up with a long text in a moment", async () => {
    await draw("a");
    await draw(`a${words(2500)}`);
    expect((await untilRest()).length).toBeLessThan(90);
  });

  it("starts again after a rest at its own pace, not with the time that went by", async () => {
    await draw("Un.");
    await draw("Un. Deux.");
    await untilRest();
    now += 60_000;
    await draw("Un. Deux. Trois.");
    await frame();
    expect(shown().length).toBeLessThan("Un. Deux. Tr".length);
  });

  it("draws at once a text that is not more of the one before", async () => {
    await draw("La première version");
    await draw("Une autre");
    expect(shown()).toBe("Une autre");
    expect(next).toBeNull();
  });

  it("draws it whole under reduced motion", async () => {
    still = true;
    await draw("a");
    await draw(`a${words(100)}`);
    await frame();
    expect(shown()).toBe(`a${words(100)}`);
    expect(next).toBeNull();
  });

  it("goes through the host's markdown, as written without one", () => {
    const html = (node: React.ReactNode) => renderToStaticMarkup(node);
    expect(html(<ModelText text={"**a**\nb"} />)).toBe(
      '<p class="break-words whitespace-pre-wrap">**a**\nb</p>',
    );
    expect(
      html(
        <TranscriptMarkdownContext value={(text) => <b>{text}</b>}>
          <ModelText text="a" />
        </TranscriptMarkdownContext>,
      ),
    ).toBe("<b>a</b>");
  });
});
