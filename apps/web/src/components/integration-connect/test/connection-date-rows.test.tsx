// SPDX-License-Identifier: Apache-2.0

/** « Mes connexions » dates a connection: reconnected over connected, last use or none. */

import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import i18n, { i18nReady } from "../../../i18n.ts";
import { connectionDateRows } from "../connection-date-rows.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const T = i18n.getFixedT("fr", "settings");
const CREATED = "2020-01-02T10:00:00Z";
const RECONNECTED = "2020-06-02T10:00:00Z";

function rows(over: { reconnected_at?: string | null; lastUsedAt?: string | null }) {
  return connectionDateRows(
    { connected_at: CREATED, reconnected_at: null, lastUsedAt: null, ...over },
    T,
  ).map((r) => ({ label: r.label, html: renderToStaticMarkup(<>{r.value}</>) }));
}

describe("connectionDateRows", () => {
  it("says « Date de connexion » with the creation date when never reconnected", () => {
    const [first] = rows({});
    expect(first!.label).toBe("Date de connexion");
    expect(first!.html).toContain(`dateTime="${CREATED}"`);
  });

  it("says « Date de reconnexion » with the reconnect date once reconnected", () => {
    const [first] = rows({ reconnected_at: RECONNECTED });
    expect(first!.label).toBe("Date de reconnexion");
    expect(first!.html).toContain(`dateTime="${RECONNECTED}"`);
    expect(first!.html).not.toContain(CREATED);
  });

  it("reads the last use relative, its exact date on hover", () => {
    const [, last] = rows({ lastUsedAt: RECONNECTED });
    expect(last!.label).toBe("Dernière utilisation");
    expect(last!.html).toContain(`dateTime="${RECONNECTED}"`);
    expect(last!.html).toContain("title=");
  });

  it("says « Aucun appel enregistré » when no call is journaled", () => {
    const [, last] = rows({ lastUsedAt: null });
    expect(last!.html).toBe("Aucun appel enregistré");
  });
});
