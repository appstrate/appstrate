// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { MeConnectionEntry } from "@appstrate/shared-types";
import { RelativeTime } from "../relative-time";

/**
 * The detail rows of « Mes connexions » that date a connection: when it was last reconnected
 * (else created) and when a call last used it.
 */
export function connectionDateRows(
  conn: Pick<MeConnectionEntry, "connected_at" | "reconnected_at" | "lastUsedAt">,
  t: TFunction,
): { label: string; value: React.ReactNode }[] {
  return [
    {
      label: t(
        conn.reconnected_at ? "connections.reconnectedAtLabel" : "connections.connectedAtLabel",
      ),
      value: <RelativeTime value={conn.reconnected_at ?? conn.connected_at} />,
    },
    {
      label: t("connections.lastUsedLabel"),
      value: conn.lastUsedAt ? (
        <RelativeTime value={conn.lastUsedAt} />
      ) : (
        t("connections.neverUsed")
      ),
    },
  ];
}
