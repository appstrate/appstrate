// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { GitFork } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import { DisabledReasonTooltip } from "../disabled-reason-tooltip";
import { usePackageFork } from "../package-detail/use-package-fork";

/**
 * The tools of an OAuth integration that declare no scope, and what the reader can do about it.
 * The scopes are the package's (`tools_policy`), so the way out depends on who reads:
 * - the author of the draft (`onEdit`): each name opens that tool's scopes;
 * - a reader of someone else's package (`forkOf`): the scopes are its publisher's, and a copy is
 *   where they can be declared, when the reader may write an integration somewhere;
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
  const fork = usePackageFork(forkOf ?? "", "integration");
  if (names.length === 0) return null;
  const forkable = !onEdit && !!forkOf && fork.deed.offered;
  return (
    <>
      <Alert
        variant="warning"
        size="sm"
        role="note"
        data-testid="integration-tools-without-permission"
        action={
          forkable ? (
            <DisabledReasonTooltip reason={fork.deed.reason}>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={fork.deed.disabled}
                onClick={fork.deed.onSelect}
                data-testid="integration-tools-without-permission-fork"
              >
                <GitFork />
                {t("fork.button")}
              </Button>
            </DisabledReasonTooltip>
          ) : undefined
        }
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
      {forkable && fork.modal}
    </>
  );
}
