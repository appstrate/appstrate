// SPDX-License-Identifier: Apache-2.0

/**
 * Switching an agent on in a space, asked about the integrations it declares that the space does not
 * run yet (`ActivationClosureDialog`): the catalogue's bulk activation and a sheet's « Accès » tab
 * both switch agents on this way. Several activations queue, asked one at a time.
 */

import { useState } from "react";
import type { PackageType } from "@appstrate/core/validation";
import { useCatalogueLibrary, useSetPackageActive } from "../hooks/use-library";
import { fetchAgentActivationDetail } from "../hooks/use-packages";
import { missingIntegrations, type MissingDependency } from "../lib/activation-closure";
import { activationGate } from "../lib/catalogue-gates";
import { cataloguePlacement, detailSpace } from "../lib/catalogue-placement";
import { ActivationClosureDialog } from "./catalogue-activation-dialog";

/** The package switched on: what the question names. */
export interface ClosureSubject {
  id: string;
  type: PackageType;
  displayName: string;
}

/** One activation waiting on the integration question. */
interface Closure {
  item: ClosureSubject;
  spaceId: string;
  missing: MissingDependency[];
}

export function useActivationClosure() {
  const { data: library } = useCatalogueLibrary();
  const activate = useSetPackageActive();
  const [closures, setClosures] = useState<Closure[]>([]);
  const closure = closures[0];
  const next = () => setClosures((queue) => queue.slice(1));
  const spaces = library?.spaces ?? [];
  const spaceNameOf = (id: string) => spaces.find((space) => space.id === id)?.name ?? id;

  const switchOn = (item: ClosureSubject, spaceId: string) =>
    activate.mutate({ spaceId, packageId: item.id, active: true });

  /**
   * Only an AGENT has a closure the target space must hold: its skills travel with it, its
   * integrations do not. The manifest is read at click time, from a space that holds the agent.
   * `true` when switching it on there waits on the question, queued: the question switches it on.
   */
  const ask = async (item: ClosureSubject, targetSpaceId: string): Promise<boolean> => {
    if (item.type !== "agent") return false;
    const row = library?.packages.agent.find((agent) => agent.id === item.id);
    const from = row ? detailSpace(cataloguePlacement(row, null), spaces, null) : undefined;
    if (!from) return false;
    let declared: { id: string }[];
    try {
      const detail = await fetchAgentActivationDetail(item.id, from);
      declared = detail.dependencies.integrations;
    } catch {
      // The question is a courtesy; the run gate is the authority.
      return false;
    }
    const missing = missingIntegrations(
      declared,
      library?.packages.integration ?? [],
      targetSpaceId,
      // A system INTEGRATION is not exempt like a system agent or skill: the target space's verdict
      // alone.
      (entry) => activationGate(entry, targetSpaceId, true).allowed,
    );
    if (missing.length === 0) return false;
    setClosures((queue) => [...queue, { item, spaceId: targetSpaceId, missing }]);
    return true;
  };

  /** Switches `item` on in `spaceId`, asked its closure first. */
  const activateIn = async (item: ClosureSubject, spaceId: string) => {
    if (!(await ask(item, spaceId))) switchOn(item, spaceId);
  };

  const dialog = closure && (
    <ActivationClosureDialog
      packageName={closure.item.displayName}
      spaceName={spaceNameOf(closure.spaceId)}
      missing={closure.missing}
      isPending={activate.isPending}
      onClose={next}
      onAgentOnly={() => {
        switchOn(closure.item, closure.spaceId);
        next();
      }}
      onActivateAll={async () => {
        next();
        // Judge the agent after every requested integration has settled, including refusals.
        await Promise.allSettled(
          closure.missing.map((entry) =>
            activate.mutateAsync({ spaceId: closure.spaceId, packageId: entry.id, active: true }),
          ),
        );
        switchOn(closure.item, closure.spaceId);
      }}
    />
  );

  return { ask, activateIn, dialog, pending: activate.isPending };
}
