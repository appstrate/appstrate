// SPDX-License-Identifier: Apache-2.0

import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import type { AgentIntegrationEntry } from "@appstrate/shared-types";
import { Modal } from "./modal";
import type { RunLauncher } from "../hooks/use-mutations";
import { usePackageDetail } from "../hooks/use-packages";
import { TextSkeleton } from "./loading-skeletons";
import { ErrorState } from "./page-states";
import { ReadSpaceProvider } from "../hooks/read-space";

/**
 * Launch-refusal recovery — lazy because it is a modal that only opens on a
 * refused launch (a 409, or a readiness verdict before any request), while launch buttons sit in the eager entry graph (agent
 * list → card → button). Its subtree reaches `IntegrationConnectionPicker` →
 * `@appstrate/core/integration` → `@afps-spec/schema`, which instantiates AJV
 * at module scope; a static edge shipped AJV + semver (~144 kB raw) to every
 * visitor. Keep this import dynamic.
 */
const MissingConnectionsModal = lazy(() =>
  import("./missing-connections-modal").then((m) => ({ default: m.MissingConnectionsModal })),
);

interface RunLaunchRecoveryProps {
  launcher: Pick<RunLauncher, "refusal" | "resumes" | "isPending" | "retry" | "dismiss">;
  packageId: string;
  /**
   * The agent's declared integrations, so a fresh connection requests exactly its scopes; read here,
   * at the refused version, for a caller that does not hold them.
   */
  integrationEntries?: AgentIntegrationEntry[];
}

/**
 * The recovery modal of a refused launch, answer or message — renders nothing otherwise. It reads
 * and connects in the space the launch was refused in, whatever space the page reads in.
 */
export function RunLaunchRecovery(props: RunLaunchRecoveryProps) {
  const { refusal } = props.launcher;
  if (refusal === null) return null;
  return (
    <ReadSpaceProvider spaceId={refusal.spaceId}>
      <Recovery {...props} refusal={refusal} />
    </ReadSpaceProvider>
  );
}

function Recovery({
  launcher,
  refusal,
  packageId,
  integrationEntries,
}: RunLaunchRecoveryProps & { refusal: NonNullable<RunLauncher["refusal"]> }) {
  const { t } = useTranslation(["agents"]);
  const { data: agent, error } = usePackageDetail("agent", packageId, {
    enabled: !integrationEntries,
    version: refusal.version,
  });
  const entries = integrationEntries ?? agent?.dependencies.integrations;
  const waiting = (
    <Modal onClose={launcher.dismiss} title={t("missingConnections.title")}>
      {!entries && error ? <ErrorState error={error} compact /> : <TextSkeleton className="py-2" />}
    </Modal>
  );
  // Without them, a connection would ask for the integration's default scopes, not the agent's.
  if (!entries) return waiting;
  return (
    // Mounted only while the modal is open — that mount is what triggers
    // the dynamic import. The fallback keeps the same modal frame so the
    // dialog appears immediately and only its body swaps.
    <Suspense fallback={waiting}>
      <MissingConnectionsModal
        key={refusal.attempt}
        onClose={launcher.dismiss}
        errors={refusal.errors}
        agentPackageId={packageId}
        version={refusal.version}
        integrationEntries={entries}
        retrying={launcher.isPending}
        beforeLaunch={refusal.beforeLaunch}
        continuesToInput={launcher.resumes}
        // The modal stays open until the retry lands, so the pickers are still
        // there if the server answers a fresh 409.
        onRetry={launcher.retry}
      />
    </Suspense>
  );
}
