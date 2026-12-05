// SPDX-License-Identifier: Apache-2.0

import { useState, type ReactNode } from "react";
import { usePackageActivation } from "../../hooks/use-library";
import { useCurrentSpaceId } from "../../hooks/use-current-space";
import { PackageAudienceDialog } from "./audience-dialog";

type Activation = ReturnType<typeof usePackageActivation>;

/**
 * `usePackageActivation` for a control that switches a package on in the working space, with the
 * one detour an organization owner or admin takes: when the activation asks the package's audience
 * first (`audienceAsked`), `activate` opens « Qui peut utiliser » with the working space ticked
 * instead of writing, and `dialog` is that dialog, to render beside the control. Everyone else
 * activates directly.
 */
export function usePackageActivationFlow(
  packageId: string,
  options?: { enabled?: boolean },
): Omit<Activation, "audience"> & { dialog: ReactNode } {
  const { audience, ...activation } = usePackageActivation(packageId, options);
  const spaceId = useCurrentSpaceId();
  // The package and the space as they were when the reader asked: the dialog outlives the offer
  // it writes, which is what makes `audience` null again.
  const [asked, setAsked] = useState<{
    item: NonNullable<Activation["audience"]>;
    spaceId: string;
    onSuccess?: () => void;
  } | null>(null);
  return {
    ...activation,
    mayActivate: activation.mayActivate || !!audience,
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
