// SPDX-License-Identifier: Apache-2.0

/** Host-provided chat inputs, shared by the sidebar list and the page thread. Must not import `@appstrate/module-chat/ui` (entry chunk). */

import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { buildScopingHeaders } from "../../lib/scoping-headers";
import { useViewAsHeader } from "../../stores/view-as-store";
import { useCurrentSpaceId } from "../../hooks/use-current-space";
import { useCurrentOrgId } from "../../hooks/use-org";
import { useStudioScope } from "../../hooks/use-scope";
import { ALL_SPACES } from "../../lib/addresses";
import { useSpaces } from "../../hooks/use-spaces";
import { actingSpaces, grantedInSomeActingSpace, isSpaceEnterable } from "../../lib/space-lists";
import { chatTransport } from "./chat-transport";

/**
 * Scoping headers + the UI language (server defaults to fr without it), read at
 * call time. Persona and space are deps so the callback's identity moves with
 * them: the module's streams read their URL once and would keep the old authority.
 */
function useChatGetHeaders() {
  const { i18n } = useTranslation("chat");
  const viewAs = useViewAsHeader();
  const spaceId = useCurrentSpaceId();
  return useCallback(
    () => ({ ...buildScopingHeaders(viewAs, spaceId), "X-Chat-Locale": i18n.language }),
    [i18n, viewAs, spaceId],
  );
}

/**
 * The space the chat is filtered to: the reader's last Studio scope in this organization (stored,
 * never in the chat's address), none for « Tous les espaces » or a space no longer enterable.
 * `known` once the space listing has answered; `ready` once the filter is settled.
 */
export function useChatFilter(): { spaceId: string | null; known: boolean; ready: boolean } {
  const scope = useStudioScope();
  const { data: spaces, isError } = useSpaces();
  const known = spaces !== undefined || isError;
  const named = scope && scope.space !== ALL_SPACES ? scope.space : null;
  const spaceId =
    named && spaces?.some((space) => space.id === named && isSpaceEnterable(space)) ? named : null;
  return { spaceId, known, ready: known };
}

/**
 * {@link chatTransport} over `getHeaders`, for the filter in force; its identity moves with it.
 * Undefined until the organization and the filter are settled: the chat's queries wait for it.
 */
function useTransportOver(getHeaders: () => Record<string, string>) {
  const orgId = useCurrentOrgId();
  const { spaceId, ready } = useChatFilter();
  return useMemo(
    () => (orgId && ready ? chatTransport(getHeaders, orgId, spaceId) : undefined),
    [getHeaders, orgId, ready, spaceId],
  );
}

/** The shell's own transport (nav badge, outside a chat page): scoping headers only, no chat locale. */
export function useShellChatTransport() {
  return useTransportOver(buildScopingHeaders);
}

/** {@link chatTransport} over the page's headers (scoping and chat locale). */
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
