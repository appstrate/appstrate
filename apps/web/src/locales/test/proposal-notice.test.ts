// SPDX-License-Identifier: Apache-2.0

/** What the notice of an accepted change of settings says in each language, one change or several. */

import { describe, expect, it } from "bun:test";
import i18next from "i18next";
import en from "../en/chat.json";
import fr from "../fr/chat.json";

describe("the notice of an accepted change of settings", () => {
  const wordsIn = async (lng: "fr" | "en", count: number) => {
    const i18n = i18next.createInstance();
    await i18n.init({
      lng,
      resources: { fr: { chat: fr }, en: { chat: en } },
      keySeparator: false,
    });
    return i18n.t("turn.notice.proposal", { ns: "chat", count });
  };

  it("is worded in French and in English", async () => {
    expect(await wordsIn("fr", 1)).toBe("Le changement que vous avez accepté est appliqué.");
    expect(await wordsIn("fr", 2)).toBe("Les 2 changements que vous avez acceptés sont appliqués.");
    expect(await wordsIn("en", 1)).toBe("The change you accepted is applied.");
    expect(await wordsIn("en", 2)).toBe("The 2 changes you accepted are applied.");
  });
});
