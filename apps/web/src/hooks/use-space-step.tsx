// SPDX-License-Identifier: Apache-2.0

import { useState, type ReactNode } from "react";
import {
  SpaceStepDialog,
  type StepChoiceSpace,
  type StepExcluded,
} from "../components/space-step-dialog";
import { settleStepPick, type StepPreselect } from "../lib/space-step";

export interface SpaceStepRequest {
  spaces: readonly StepChoiceSpace[];
  title: string;
  /** The verb of the confirm button (« Lancer »). */
  confirm: string;
  preselect?: StepPreselect;
  ownerSpaceId?: string | null;
  excluded?: StepExcluded;
  hints?: Readonly<Record<string, string>>;
  destructive?: boolean;
  /** A Promise keeps the step open and pending until it settles; a rejection leaves it open. */
  onPick: (spaceId: string) => void | Promise<void>;
}

/**
 * The space step as a state modal of the component that offers it: `ask` opens it, `node` is the
 * dialog while open (render it beside the trigger).
 */
export function useSpaceStep(): {
  ask: (request: SpaceStepRequest) => void;
  node: ReactNode;
  pending: boolean;
} {
  const [request, setRequest] = useState<SpaceStepRequest | null>(null);
  const [pending, setPending] = useState(false);

  const node = request && (
    <SpaceStepDialog
      title={request.title}
      confirm={request.confirm}
      spaces={request.spaces}
      preselect={request.preselect}
      ownerSpaceId={request.ownerSpaceId}
      excluded={request.excluded}
      hints={request.hints}
      destructive={request.destructive}
      pending={pending}
      onClose={() => setRequest(null)}
      onConfirm={(spaceId) =>
        void settleStepPick(request.onPick, spaceId, () => setPending(true)).then((closed) => {
          setPending(false);
          if (closed) setRequest(null);
        })
      }
    />
  );
  return { ask: setRequest, node, pending };
}
