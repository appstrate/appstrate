// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { useCurrentSpaceId } from "../../hooks/use-scope";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { roleI18nKey, usePermissions } from "../../hooks/use-permissions";
import { spaceRoleLabel } from "../../hooks/use-roles";
import { useOrg } from "../../hooks/use-org";
import { useSpaces } from "../../hooks/use-spaces";
import { actingSpaces } from "../../lib/space-lists";
import { accessStanding, limitedGrants, resolveChatCapabilities } from "./chat-access";

/** The conversation's scope, as its stored row states it. */
export interface ConversationScope {
  spaceId: string | null;
  restricted: boolean;
}

/**
 * The caller's standing and rights, `null` while they load: a verdict on a set still in flight reads
 * as a denial. `conversation`: `null` for none stored yet (it acts in every space the chat acts in),
 * `undefined` while it loads.
 */
export function useChatAccess(conversation: ConversationScope | null | undefined) {
  const { t } = useTranslation(["chat", "settings"]);
  const { ready, orgRole } = usePermissions();
  const orgPermissions = useOrg().currentOrg?.permissions;
  const spaceId = useCurrentSpaceId();
  const spanning = useSpansSpaces();
  const { data: spaces } = useSpaces();
  if (!ready || orgRole === null || conversation === undefined) return null;

  const roleIn = (id: string | null | undefined) =>
    spaceRoleLabel(spaces?.find((s) => s.id === id)?.role, (key) => t(key));
  const originSpace = spaces?.find((s) => s.id === conversation?.spaceId);
  const acting = actingSpaces(spaces);
  return {
    standing: accessStanding({
      overview: spanning,
      orgRole: t(`settings:${roleI18nKey(orgRole)}`),
      workingRole: roleIn(spaceId),
      origin: originSpace ? { name: originSpace.name, role: roleIn(originSpace.id) } : null,
    }),
    capabilities: resolveChatCapabilities({
      spaces: conversation?.restricted
        ? limitedGrants(acting, conversation.spaceId, orgPermissions ?? [])
        : acting,
    }),
  };
}
