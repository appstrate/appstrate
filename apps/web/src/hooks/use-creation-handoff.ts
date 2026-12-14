// SPDX-License-Identifier: Apache-2.0

import { useNavigate, useSearchParams } from "react-router-dom";
import {
  CREATE_INTEGRATION_PARAM,
  chatDraftNavigationState,
  type CreationResource,
} from "../lib/creation-handoff";
import { useUrlModal } from "./use-url-modal";
import { useChatPath } from "./use-scope";

const COMPANIONS = [CREATE_INTEGRATION_PARAM];

/**
 * The creation chooser of a package type, at `?create=<type>`. `canCreate` is the WORKING space's
 * grant: the chooser and its chat door open only there. `open` asks nothing itself: its callers
 * offer it where creating is allowed, after entering the space it acts in (`useSpaceAction`).
 */
export function useCreationHandoff(resource: CreationResource, canCreate: boolean) {
  const param = useUrlModal("create", COMPANIONS);
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const chat = useChatPath();

  const open = () => param.open(resource);

  const openChat = (prompt: string) => {
    if (!canCreate) return;
    navigate(chat(), { replace: true, state: chatDraftNavigationState(prompt) });
  };

  return {
    /** The integration an agent creation starts with (`?integration=`); unverified, the creation resolves it. */
    integrationId: resource === "agent" ? search.get(CREATE_INTEGRATION_PARAM) : null,
    isOpen: canCreate && param.value === resource,
    open,
    close: param.close,
    /** Leaves the chooser for the MCP URL wizard. */
    leave: (to: string) => navigate(to, { replace: true }),
    openChat,
  };
}
