// SPDX-License-Identifier: Apache-2.0

/** Host-provided chat inputs, shared by the sidebar list and the page thread. Must not import `@appstrate/module-chat/ui` (entry chunk). */

import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { buildScopingHeaders, scopingHeadersOf } from "../../lib/scoping-headers";
import { useViewAsHeader } from "../../stores/view-as-store";
import { useStudioSpace, useCurrentOrgId } from "../../hooks/use-scope";
import { ALL_SPACES } from "../../lib/addresses";
import { useSpaces } from "../../hooks/use-spaces";
import { actingSpaces, grantedInSomeActingSpace } from "../../lib/space-lists";
import { chatTransport } from "./chat-transport";

/**
 * The address's scoping headers, the UI language (server defaults to fr without it) and the
 * browser's time zone. Built from
 * the page's organization, space and persona, so the callback's identity moves with them: the
 * module's streams read their URL once and would keep the old authority.
 */
function useChatGetHeaders() {
  const { i18n } = useTranslation("chat");
  const orgId = useCurrentOrgId();
  const { spaceId } = useChatFilter();
  const viewAs = useViewAsHeader();
  return useCallback(
    () => ({
      ...scopingHeadersOf({ orgId, spaceId }, viewAs),
      "X-Chat-Locale": i18n.language,
      "X-Chat-Time-Zone": Intl.DateTimeFormat().resolvedOptions().timeZone,
    }),
    [i18n, orgId, spaceId, viewAs],
  );
}

/**
 * The space the chat is filtered to: the one its Work address names, none under « Tous les
 * espaces » (and outside the Work shell). It is also the origin of a new conversation.
 */
export function useChatFilter(): { spaceId: string | null } {
  const space = useStudioSpace();
  return { spaceId: space && space !== ALL_SPACES ? space : null };
}

/**
 * {@link chatTransport} over `getHeaders`, for the filter in force; its identity moves with it.
 * Undefined until the organization is known: the chat's queries wait for it.
 */
function useTransportOver(getHeaders: () => Record<string, string>) {
  const orgId = useCurrentOrgId();
  const { spaceId } = useChatFilter();
  return useMemo(
    () => (orgId ? chatTransport(getHeaders, orgId, spaceId) : undefined),
    [getHeaders, orgId, spaceId],
  );
}

/** The shell's own transport (nav badge, outside a chat page): scoping headers only. */
export function useShellChatTransport() {
  return useTransportOver(buildScopingHeaders);
}

/** {@link chatTransport} over the page's headers. */
export function useChatTransport() {
  return useTransportOver(useChatGetHeaders());
}

/** The `chat` namespace's `t`, in the shape the module takes. */
export function useChatTranslate() {
  const { t } = useTranslation("chat");
  return useCallback(
    (key: string, params?: Record<string, string | number>) => t(key, params ?? {}),
    [t],
  );
}

/**
 * The grants the chat module reads as its own: "some space where the chat may act grants it" (a
 * conversation acts in the spaces the caller names, never in the working one the host merely
 * stands in).
 */
export function useChatCan() {
  const { data: spaces } = useSpaces();
  return useCallback(
    (permission: string) => grantedInSomeActingSpace(spaces, permission),
    [spaces],
  );
}

/**
 * The ids of the spaces the chat acts in (the backend's acting set), `null` until the space
 * listing has answered. The module lists the skills of these, and a new conversation takes the
 * selected space as its origin only when it is one of them.
 */
export function useChatActingSpaceIds(): string[] | null {
  const { data: spaces } = useSpaces();
  return useMemo(() => (spaces ? actingSpaces(spaces).map((space) => space.id) : null), [spaces]);
}
