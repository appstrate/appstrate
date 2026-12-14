// SPDX-License-Identifier: Apache-2.0

import { useNavigate, useSearchParams } from "react-router-dom";
import {
  CREATE_INTEGRATION_PARAM,
  CREATE_SPACE_PARAM,
  chatDraftNavigationState,
  type CreationResource,
} from "../lib/creation-handoff";
import { useUrlModal } from "./use-url-modal";
import { useChatPath, useCurrentSpaceId } from "./use-scope";
import { useSpansSpaces } from "./use-spans-spaces";

const COMPANIONS = [CREATE_INTEGRATION_PARAM, CREATE_SPACE_PARAM];

/**
 * The creation chooser of a package type, at `?create=<type>`. It acts in `space`: the working
 * space when it is among `targets` (the spaces granting the write), and in « Tous les espaces »
 * the one the click chose, which rides in the address (`?in=`) so a reload reopens the same
 * creation. Without a valid space the chooser does not open. `open` asks nothing itself: its
 * callers offer it where creating is allowed, after entering the space it acts in
 * (`useSpaceAction`).
 */
export function useCreationHandoff(resource: CreationResource, targets: readonly { id: string }[]) {
  const param = useUrlModal("create", COMPANIONS);
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const chat = useChatPath();
  const spanning = useSpansSpaces();
  const workingSpaceId = useCurrentSpaceId();
  const space =
    targets.find(
      (target) => target.id === (spanning ? search.get(CREATE_SPACE_PARAM) : workingSpaceId),
    )?.id ?? null;

  /** Opens the chooser in `spaceId`; across spaces the address carries it with the modal. */
  const open = (spaceId: string) =>
    param.open(resource, spanning ? { [CREATE_SPACE_PARAM]: spaceId } : undefined);

  const openChat = (prompt: string) => {
    if (!space) return;
    navigate(chat(), { replace: true, state: chatDraftNavigationState(prompt) });
  };

  return {
    /** The space the chooser and what it leads to act in; `null` when none is valid. */
    space,
    /** The integration an agent creation starts with (`?integration=`); unverified, the creation resolves it. */
    integrationId: resource === "agent" ? search.get(CREATE_INTEGRATION_PARAM) : null,
    isOpen: space !== null && param.value === resource,
    open,
    close: param.close,
    /** Leaves the chooser for the MCP URL wizard. */
    leave: (to: string) => navigate(to, { replace: true }),
    openChat,
  };
}
