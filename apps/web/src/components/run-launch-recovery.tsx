// SPDX-License-Identifier: Apache-2.0

import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import type { AgentIntegrationEntry } from "@appstrate/shared-types";
import { Modal } from "./modal";
import type { RunLauncher } from "../hooks/use-mutations";
import { TextSkeleton } from "./loading-skeletons";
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

/**
 * The recovery modal of a refused launch (`useRunLauncher`, an answer, a message) — renders nothing otherwise. It reads
 * and connects in the space the launch was refused in, whatever space the page reads in.
 */
export function RunLaunchRecovery({
  launcher,
  packageId,
  integrationEntries,
}: {
  launcher: Pick<RunLauncher, "refusal" | "resumes" | "isPending" | "retry" | "dismiss">;
  packageId: string;
  /** The agent's declared integrations, so a fresh connection requests exactly its scopes. */
  integrationEntries: AgentIntegrationEntry[] | undefined;
}) {
  const { t } = useTranslation(["agents"]);
  const refusal = launcher.refusal;
  if (refusal === null) return null;
  return (
    // Mounted only while the modal is open — that mount is what triggers
    // the dynamic import. The fallback keeps the same modal frame so the
    // dialog appears immediately and only its body swaps.
    <ReadSpaceProvider spaceId={refusal.spaceId}>
      <Suspense
        fallback={
          <Modal onClose={launcher.dismiss} title={t("missingConnections.title")}>
            <TextSkeleton className="py-2" />
          </Modal>
        }
      >
        <MissingConnectionsModal
          key={refusal.attempt}
          onClose={launcher.dismiss}
          errors={refusal.errors}
          agentPackageId={packageId}
          version={refusal.version}
          integrationEntries={integrationEntries}
          retrying={launcher.isPending}
          beforeLaunch={refusal.beforeLaunch}
          continuesToInput={launcher.resumes}
          // The modal stays open until the retry lands, so the pickers are still
          // there if the server answers a fresh 409.
          onRetry={launcher.retry}
        />
      </Suspense>
    </ReadSpaceProvider>
  );
}
