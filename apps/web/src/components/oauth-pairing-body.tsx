// SPDX-License-Identifier: Apache-2.0

/**
 * Pairing-token UI the credential modal renders for an OAuth model provider. Closing the modal
 * or switching provider cancels nothing: `<PendingPairingsWatcher>` polls the pairing to its end
 * and owns the global side effects.
 */

import { useEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { RefreshCw } from "lucide-react";
import { toastError } from "../lib/mutation-error";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import { CopyButton } from "@appstrate/ui/components/copy-button";
import { Spinner } from "@appstrate/ui/components/spinner";
import {
  useCreateModelProviderPairing,
  useModelProviderPairingStatus,
} from "../hooks/use-model-provider-pairing";
import { useCurrentOrgId } from "../hooks/use-scope";
import { addPendingPairing, markPairingShown, resumablePairing } from "../stores/pairing-store";
import { pairingRequestBody, type PairingTarget } from "../lib/oauth-pairing";

interface OAuthPairingBodyProps {
  providerId: string;
  /** A new subscription and its owner, or the existing credential to reconnect. */
  target: PairingTarget;
  /**
   * Fires once the helper has consumed the pairing token and the platform
   * has persisted the credential. Caller is responsible for closing the
   * surrounding modal.
   */
  onConnected?: (credentialId: string) => void;
  /**
   * Reports whether a pairing is in flight (minted, its outcome not
   * yet known). Hosts use it to confirm-on-close so an accidental
   * dismiss doesn't drop the visible command mid-connection.
   */
  onBusyChange?: (busy: boolean) => void;
}

export function OAuthPairingBody(props: OAuthPairingBodyProps) {
  const orgId = useCurrentOrgId();
  if (!orgId) return null;
  return <PairingBody {...props} orgId={orgId} />;
}

function PairingBody({
  providerId,
  target,
  onConnected,
  onBusyChange,
  orgId,
}: OAuthPairingBodyProps & { orgId: string }) {
  const { t } = useTranslation(["settings", "common"]);
  const [pairing, setPairing] = useState(() => resumablePairing({ orgId, providerId, target }));
  const pairingId = pairing?.id ?? null;

  const createPairing = useCreateModelProviderPairing();
  const { state, credentialId } = useModelProviderPairingStatus(pairingId);

  const firedRef = useRef(false);

  useEffect(() => {
    if (pairing || createPairing.isPending) return;
    void generatePairing();
    // oxlint-disable-next-line react/exhaustive-deps
  }, []);

  useEffect(() => (pairingId ? markPairingShown(pairingId) : undefined), [pairingId]);

  // Notify the parent for in-context behavior (auto-select the resulting
  // credential, close the modal). Deferred via queueMicrotask so the parent's
  // setState-on-close doesn't tear into this effect.
  useEffect(() => {
    if (state !== "connected" || !credentialId) return;
    if (firedRef.current) return;
    firedRef.current = true;
    if (onConnected) queueMicrotask(() => onConnected(credentialId));
    // oxlint-disable-next-line react/exhaustive-deps
  }, [state, credentialId]);

  // Report "busy" while a token is minted and its outcome awaited — hosts use it
  // to confirm before an accidental dismiss. Ref keeps the latest callback
  // without making it an effect dependency; reset to false on unmount.
  const onBusyChangeRef = useRef(onBusyChange);
  useEffect(() => {
    onBusyChangeRef.current = onBusyChange;
  });
  const busy = !!pairing && state === "pending";
  useEffect(() => {
    onBusyChangeRef.current?.(busy);
  }, [busy]);
  useEffect(() => () => onBusyChangeRef.current?.(false), []);

  // A refused redeem ends like an expired token: the command is spent.
  const isSpent = state === "expired" || state === "failed" || state === "lost";
  const command = pairing?.command ?? "";

  async function generatePairing() {
    firedRef.current = false;
    try {
      const res = await createPairing.mutateAsync({
        body: pairingRequestBody({ providerId, ...target }),
      });
      setPairing({ id: res.id, command: res.command });
      addPendingPairing(
        { id: res.id, providerId, target, expiresAt: res.expiresAt, orgId },
        res.command,
      );
    } catch (err) {
      toastError(err);
    }
  }

  async function handleRegenerate() {
    setPairing(null);
    await generatePairing();
  }

  return (
    <div className="flex flex-col gap-4 text-sm">
      <p>{t("credentials.oauth.cliInstructions")}</p>

      {createPairing.isPending || !pairing ? (
        <div className="bg-muted text-muted-foreground flex items-center gap-2 rounded-md p-3 text-xs">
          <Spinner />
          <span>{t("credentials.oauth.generatingCommand")}</span>
        </div>
      ) : isSpent ? (
        <Alert
          variant="warning"
          action={
            <Button type="button" variant="outline" size="sm" onClick={handleRegenerate}>
              <RefreshCw className="mr-1.5" />
              {t("credentials.oauth.regenerateCommand")}
            </Button>
          }
        >
          <AlertDescription>
            {t(
              state === "failed"
                ? "credentials.oauth.pairingFailed"
                : "credentials.oauth.pairingExpired",
            )}
          </AlertDescription>
        </Alert>
      ) : (
        <>
          <div className="bg-muted relative flex items-center gap-2 rounded-md p-3 font-mono text-xs">
            <code className="flex-1 break-all whitespace-pre-wrap">{command}</code>
            <CopyButton
              variant="text"
              value={command}
              label={t("credentials.oauth.copy")}
              aria-label={t("credentials.oauth.copyCommand")}
              className="shrink-0"
            />
          </div>
          <ul className="text-muted-foreground flex list-disc flex-col gap-1 pl-4 text-xs">
            <li>
              <Trans
                t={t}
                i18nKey="credentials.oauth.cliStepNode"
                components={{ code: <code className="text-foreground font-mono" /> }}
              />
            </li>
            <li>{t("credentials.oauth.cliStepBrowser")}</li>
            <li>{t("credentials.oauth.cliStepKeepOpen")}</li>
          </ul>
          <div className="text-muted-foreground flex items-center gap-2 text-xs">
            <Spinner />
            <span>{t("credentials.oauth.cliWaiting")}</span>
          </div>
        </>
      )}
    </div>
  );
}
