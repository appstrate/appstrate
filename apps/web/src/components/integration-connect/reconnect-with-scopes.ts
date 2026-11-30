// SPDX-License-Identifier: Apache-2.0

import { ShieldPlus } from "lucide-react";
import type { MenuAction } from "../../lib/menu-action";
import type { useHostedConnectPopup } from "./use-hosted-connect-popup";

type OpenPopup = ReturnType<typeof useHostedConnectPopup>["openPopup"];

/**
 * A connection menu's « reconnect with these scopes »: hidden unless the reader may reconnect
 * (`enabled`) and the connection holds a request for scopes.
 */
export function reconnectWithScopesAction({
  label,
  openPopup,
  enabled,
  scopes,
  testId,
  ...input
}: Omit<Parameters<OpenPopup>[0], "scopes"> & {
  label: string;
  openPopup: OpenPopup;
  enabled: boolean;
  scopes: readonly string[] | null | undefined;
  testId: string;
}): MenuAction {
  const requested = scopes ?? [];
  return {
    id: "reconnect-scopes",
    label,
    icon: ShieldPlus,
    onSelect: () => void openPopup({ ...input, scopes: [...requested] }),
    hidden: !enabled || requested.length === 0,
    testId,
  };
}
