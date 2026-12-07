// SPDX-License-Identifier: Apache-2.0

import { useState, type ReactNode } from "react";
import { usePackageActivation } from "../../hooks/use-library";
import { useCurrentSpaceId } from "../../hooks/use-current-space";
import { PackageAudienceDialog } from "./audience-dialog";

type Activation = ReturnType<typeof usePackageActivation>;

export type PackageActivationFlow = ReturnType<typeof usePackageActivationFlow>;

/** `usePackageActivation`, whose `activate` opens `dialog` where it asks the audience first. */
export function usePackageActivationFlow(
  packageId: string,
  options?: { enabled?: boolean },
): Omit<Activation, "audience"> & { dialog: ReactNode } {
  const { audience, ...activation } = usePackageActivation(packageId, options);
  const spaceId = useCurrentSpaceId();
  // Held from the click: the offer the dialog writes makes `audience` null again.
  const [asked, setAsked] = useState<{
    item: NonNullable<Activation["audience"]>;
    spaceId: string;
    onSuccess?: () => void;
  } | null>(null);
  return {
    ...activation,
    // Not while the libraries load: the question « Accès » asks is not known yet.
    mayActivate: !activation.loading && (activation.mayActivate || !!audience),
    refusal: audience ? null : activation.refusal,
    activate: (opts) => {
      if (audience && spaceId) setAsked({ item: audience, spaceId, onSuccess: opts?.onSuccess });
      else activation.activate(opts);
    },
    dialog: asked && (
      <PackageAudienceDialog
        item={asked.item}
        activation={{ spaceId: asked.spaceId, onActivated: asked.onSuccess }}
        onClose={() => setAsked(null)}
      />
    ),
  };
}
