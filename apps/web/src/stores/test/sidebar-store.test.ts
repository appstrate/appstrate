// SPDX-License-Identifier: Apache-2.0

/**
 * The shell bars' width (the Work sidebar, the Account and Organization rails), as stored per browser: a width outside its bounds is brought back
 * inside them, anything unusable falls back to the default (null), and only a commit writes.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

import { LOCAL_STORAGE_KEYS, storageKey } from "@appstrate/ui/local-storage";

const KEY = storageKey(LOCAL_STORAGE_KEYS.sidebarWidth);
const storage = installFakeStorage();

const {
  SIDEBAR_WIDTH,
  sidebarMaxWidth,
  sidebarWidthStyle,
  clampSidebarWidth,
  useSidebarWidthStore,
} = await import("../sidebar-store.ts");
const { createPanelWidthStore, parseStoredWidth } = await import("../panel-width-store.ts");
const parse = (value: unknown) => parseStoredWidth(value, (width) => clampSidebarWidth(width));

describe("the shell bars' width", () => {
  afterEach(() => storage.clear());

  it("defaults to 256 px and stays between 200 and 360 px", () => {
    expect(SIDEBAR_WIDTH.default).toBe(256);
    expect(clampSidebarWidth(100)).toBe(200);
    expect(clampSidebarWidth(320)).toBe(320);
    expect(clampSidebarWidth(2000)).toBe(360);
  });

  it("caps its ceiling at 30% of a narrow window, never below the default", () => {
    expect(sidebarMaxWidth(1920)).toBe(SIDEBAR_WIDTH.max);
    expect(sidebarMaxWidth(1100)).toBe(330);
    expect(sidebarMaxWidth(800)).toBe(SIDEBAR_WIDTH.default);
    expect(clampSidebarWidth(350, sidebarMaxWidth(1100))).toBe(330);
    expect(clampSidebarWidth(100, sidebarMaxWidth(800))).toBe(SIDEBAR_WIDTH.min);
  });

  it("sets one CSS variable under the same cap, so a stored width follows the window", () => {
    expect(Object.entries(sidebarWidthStyle(320))).toEqual([
      ["--sidebar-width", "min(320px, max(256px, 30vw))"],
    ]);
    expect(Object.entries(sidebarWidthStyle(null))).toEqual([
      ["--sidebar-width", "min(256px, max(256px, 30vw))"],
    ]);
  });

  it("reads a stored width back, clamped", () => {
    expect(parse(320)).toBe(320);
    expect(parse(100)).toBe(SIDEBAR_WIDTH.min);
    expect(parse(480)).toBe(SIDEBAR_WIDTH.max);
  });

  it("falls back to the default when nothing usable is stored", () => {
    for (const value of [null, "", "wide", "320", -5, 0, Number.NaN, Infinity, {}]) {
      expect(parse(value)).toBeNull();
    }
  });

  it("is stored under one key for every shell, read back when the store is made", () => {
    expect(KEY).toBe("appstrate:web:sidebarWidth");
    storage.setItem(KEY, "300");
    // What the first render paints: the stored width, never the default then a jump.
    const store = createPanelWidthStore(LOCAL_STORAGE_KEYS.sidebarWidth, (w) =>
      clampSidebarWidth(w),
    );
    expect(store.getState().width).toBe(300);
  });

  it("follows a drag without writing, then persists the commit", () => {
    const { setLive, commit } = useSidebarWidthStore.getState();
    setLive(300);
    expect(useSidebarWidthStore.getState().width).toBe(300);
    expect(storage.getItem(KEY)).toBeNull();
    commit(300.4);
    expect(useSidebarWidthStore.getState().width).toBe(300);
    expect(storage.getItem(KEY)).toBe("300");
  });

  it("resets to the default on a null commit", () => {
    useSidebarWidthStore.getState().commit(320);
    useSidebarWidthStore.getState().commit(null);
    expect(useSidebarWidthStore.getState().width).toBeNull();
    expect(storage.getItem(KEY)).toBeNull();
  });
});
