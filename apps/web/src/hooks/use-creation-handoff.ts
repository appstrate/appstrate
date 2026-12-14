// SPDX-License-Identifier: Apache-2.0

import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  CREATE_INTEGRATION_PARAM,
  CREATE_SPACE_PARAM,
  chatDraftNavigationState,
  type CreationResource,
} from "../lib/creation-handoff";
import { searchOf } from "../lib/url-search";
import { modalParamStep, useUrlModal } from "./use-url-modal";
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
  const location = useLocation();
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
  const open = (spaceId: string) => {
    const step = modalParamStep(location, "create", resource, COMPANIONS);
    if (step.back) return;
    const params = new URLSearchParams(step.search);
    if (spanning) params.set(CREATE_SPACE_PARAM, spaceId);
    navigate(
      { pathname: location.pathname, search: searchOf(params), hash: location.hash },
      { replace: step.replace, state: step.state },
    );
  };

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
