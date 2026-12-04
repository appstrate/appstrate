// SPDX-License-Identifier: Apache-2.0

import { useState, type ReactNode } from "react";
import { usePackageActivation } from "../../hooks/use-library";
import { PackageAudienceDialog } from "./audience-dialog";

type Activation = ReturnType<typeof usePackageActivation>;

/**
 * `usePackageActivation` for a control that switches a package on in the working space, with the
 * one detour an organization owner or admin takes: when the activation asks the package's audience
 * first (`audienceAsked`), `activate` opens « Qui peut utiliser » instead of writing, and `dialog`
 * is that dialog, to render beside the control. Everyone else activates directly, as before.
 */
export function usePackageActivationFlow(
  packageId: string,
  options?: { enabled?: boolean },
): Omit<Activation, "audience"> & { dialog: ReactNode } {
  const { audience, ...activation } = usePackageActivation(packageId, options);
  // The package and the space as they were when the reader asked: the dialog outlives the offer
  // it writes, which is what makes `audience` null again.
  const [asked, setAsked] = useState<
    (NonNullable<Activation["audience"]> & { onSuccess?: () => void }) | null
  >(null);
  return {
    ...activation,
    mayActivate: activation.mayActivate || !!audience,
    refusal: audience ? null : activation.refusal,
    activate: (opts) => {
      if (audience) setAsked({ ...audience, onSuccess: opts?.onSuccess });
      else activation.activate(opts);
    },
    dialog: asked && (
      <PackageAudienceDialog
        item={asked.item}
        activation={{
          personal: asked.personal,
          manual: asked.manual,
          activateHere: activation.activate,
          pending: activation.pending,
          onActivated: asked.onSuccess,
        }}
        onClose={() => setAsked(null)}
      />
    ),
  };
}
