// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { GitFork } from "lucide-react";
import { packagePermission } from "@appstrate/core/permissions";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import { useSpacesFor } from "../../hooks/use-space-action";
import { splitPackageRef } from "../../lib/package-paths";
import { ForkPackageModal } from "../fork-package-modal";
import { deedInSpaces, spaceDeedLabels } from "../space-deed";
import { SpaceChoiceDropdown } from "../space-choice-menu";

/**
 * The tools of an OAuth integration that declare no scope, and what the reader can do about it.
 * The scopes are the package's (`tools_policy`), so the way out depends on who reads:
 * - the author of the draft (`onEdit`): each name opens that tool's scopes;
 * - a reader of someone else's package (`forkOf`): the scopes are its publisher's, and a copy is
 *   where they can be declared, when the reader may write a package somewhere;
 * - anyone else: who declares them, and nothing to click.
 */
export function ToolsWithoutPermissionNotice({
  names,
  onEdit,
  forkOf,
}: {
  names: readonly string[];
  onEdit?: (name: string) => void;
  /** The package to duplicate, when the reader does not own it. */
  forkOf?: string;
}) {
  const { t } = useTranslation(["agents", "common"]);
  if (names.length === 0) return null;
  return (
    <Alert
      variant="warning"
      size="sm"
      data-testid="integration-tools-without-permission"
      action={forkOf && !onEdit ? <ForkAction packageId={forkOf} /> : undefined}
    >
      <AlertTitle>{t("integrationTools.withoutScopes", { count: names.length })}</AlertTitle>
      <AlertDescription>
        <p>
          {onEdit
            ? t("integrationTools.withoutScopesEdit")
            : t("integrationTools.withoutScopesReadOnly")}
        </p>
        <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
          {names.map((name) => (
            <li key={name}>
              {onEdit ? (
                <Button
                  type="button"
                  variant="link"
                  className="h-auto p-0 font-mono text-xs"
                  onClick={() => onEdit(name)}
                  aria-label={t("integrationTools.withoutScopesEditTool", { name })}
                  data-testid={`integration-tools-without-permission-edit-${name}`}
                >
                  {name}
                </Button>
              ) : (
                <code className="font-mono">{name}</code>
              )}
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}

/** « Dupliquer », in the space the reader may write a package in (asked in « Tous les espaces »). */
function ForkAction({ packageId }: { packageId: string }) {
  const { t } = useTranslation(["agents", "common"]);
  const [forkSpaceId, setForkSpaceId] = useState<string | null>(null);
  const writers = useSpacesFor({ permission: packagePermission("integration", "write") });
  const deed = deedInSpaces(
    writers.on,
    writers.targets,
    spaceDeedLabels(t, "spaceChoice.fork", "spaceChoice.forkIn"),
    setForkSpaceId,
  );
  if (!deed.offered) return null;
  return (
    <>
      <SpaceChoiceDropdown choice={deed.inSpaces}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={deed.inSpaces ? undefined : deed.onSelect}
          data-testid="integration-tools-without-permission-fork"
        >
          <GitFork />
          {deed.label ?? t("fork.button")}
        </Button>
      </SpaceChoiceDropdown>
      {forkSpaceId && (
        <ForkPackageModal
          spaceId={forkSpaceId}
          onClose={() => setForkSpaceId(null)}
          packageId={packageId}
          defaultName={splitPackageRef(packageId).name}
          type="integration"
        />
      )}
    </>
  );
}
