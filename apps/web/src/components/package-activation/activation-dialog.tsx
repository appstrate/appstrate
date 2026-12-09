// SPDX-License-Identifier: Apache-2.0

// « Activation de « {{name}} » »: every space that holds the package, with its switch. Access is
// « Accès »'s (saved on « Enregistrer »); a switch here acts at once, as the space's library does.

import { useId } from "react";
import { useTranslation } from "react-i18next";
import type { PackageType } from "@appstrate/core/validation";
import { Button } from "@appstrate/ui/components/button";
import { Switch } from "@appstrate/ui/components/switch";
import { Modal } from "../modal";
import { HereBadge } from "../here-badge";
import { SpaceName, type SpaceListed } from "../space-name";
import { TextSkeleton } from "../loading-skeletons";
import { libraryRow, useCatalogueLibrary, useSetPackageActive } from "../../hooks/use-library";
import { useSpaces } from "../../hooks/use-spaces";
import { useHereSpaceId } from "../../hooks/use-overview-mode";
import { activationSpaces, type ActivationSpaceRow } from "../../lib/activation-spaces";
import { ACTIVATION_REFUSAL_KEY } from "../../lib/catalogue-gates";
import { errorMessage } from "../../lib/mutation-error";
import { spaceLabel } from "../../lib/space-label";
import { useAgentMissingIn } from "./use-agent-missing-in";

interface PackageActivationDialogProps {
  item: { id: string; name: string };
  onClose: () => void;
}

export function PackageActivationDialog({ item, onClose }: PackageActivationDialogProps) {
  const { t } = useTranslation(["settings", "common"]);
  const library = useCatalogueLibrary();
  const type = libraryRow(library.data, item.id)?.type;
  return (
    <Modal
      onClose={onClose}
      title={t("activation.title", { name: item.name || item.id })}
      description={t("activation.description", { context: type })}
      className="sm:max-w-xl"
      actions={
        <Button type="button" variant="outline" onClick={onClose}>
          {t("btn.close", { ns: "common" })}
        </Button>
      }
    >
      <PackageActivationList packageId={item.id} />
    </Modal>
  );
}

/** The dialog's body: one row per space holding the package, its switch acting at once. */
export function PackageActivationList({ packageId }: { packageId: string }) {
  const { t } = useTranslation(["settings", "common"]);
  const library = useCatalogueLibrary();
  const listing = useSpaces();
  const hereSpaceId = useHereSpaceId();
  const setActive = useSetPackageActive();
  const missingIn = useAgentMissingIn(packageId);
  const loaded = libraryRow(library.data, packageId);

  if (!loaded || !listing.data) {
    if (library.isLoading || listing.isLoading) return <TextSkeleton lines={4} />;
    return (
      <p className="text-muted-foreground text-sm">
        {library.error
          ? errorMessage(library.error)
          : t("error.resourceUnavailable", { ns: "common" })}
      </p>
    );
  }
  const rows = activationSpaces(loaded, listing.data, hereSpaceId);
  if (rows.length === 0) {
    return (
      <p className="text-muted-foreground text-sm" data-testid="activation-empty">
        {t("activation.empty", { context: loaded.type })}
      </p>
    );
  }
  const flipping = setActive.isPending ? setActive.variables?.spaceId : undefined;
  return (
    <ul
      aria-label={t("activation.list")}
      className="divide-border max-h-[min(24rem,50svh)] divide-y overflow-y-auto rounded-lg border"
    >
      {rows.map((row) => (
        <ActivationRow
          key={row.space.id}
          row={row}
          type={loaded.type}
          hint={row.active ? (missingIn?.(row.space.id) ?? null) : null}
          pending={flipping === row.space.id}
          onFlip={(active) => setActive.mutate({ spaceId: row.space.id, packageId, active })}
        />
      ))}
    </ul>
  );
}

function ActivationRow({
  row,
  type,
  hint,
  pending,
  onFlip,
}: {
  row: ActivationSpaceRow<SpaceListed & { id: string }>;
  type: PackageType;
  hint: string | null;
  pending: boolean;
  onFlip: (active: boolean) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const id = useId();
  const refusal = row.refusal && t(ACTIVATION_REFUSAL_KEY[row.refusal], { ns: "common" });
  const lines = [
    row.home && t("reach.owner"),
    row.active ? t("activation.on", { context: type }) : t("activation.off", { context: type }),
    hint,
    refusal,
  ].filter(Boolean);
  return (
    <li
      className="flex items-start justify-between gap-3 px-3 py-2.5"
      data-testid={`activation-space-${row.space.id}`}
    >
      <label htmlFor={id} className="grid min-w-0 gap-1">
        <SpaceName space={row.space} size="md">
          {row.here && <HereBadge />}
        </SpaceName>
        <span className="text-muted-foreground grid gap-0.5 text-xs">
          {lines.map((line) => (
            <span key={line as string}>{line}</span>
          ))}
        </span>
      </label>
      <Switch
        id={id}
        className="mt-1"
        checked={row.active}
        disabled={!row.allowed || pending}
        aria-label={t("activation.switch", { space: spaceLabel(row.space, t) })}
        onCheckedChange={onFlip}
        data-testid={`activation-switch-${row.space.id}`}
      />
    </li>
  );
}
