// SPDX-License-Identifier: Apache-2.0

import { PendingButton } from "@/components/app-ui/pending-button";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import { SettingsHeading } from "../settings/settings-heading";
import { UnsavedChangesModal } from "../unsaved-changes-modal";
import type { PackageEditor, PackageEditorTab } from "./use-package-editor";

/** Every type is edited in its Package AFPS. */
export type EditablePackageType = "agent" | "skill" | "integration";

/**
 * What every package editor draws around its sections: the open section's heading, the save bar
 * when something changed, and the unsaved-changes guard. `readOnly`: the definition is read, not
 * edited — that notice under the heading, every control disabled, no save bar.
 */
export function PackageEditorFrame({
  editor,
  tabs,
  descriptions,
  readOnly,
  children,
}: {
  editor: PackageEditor;
  /** The sections, labelled as the settings rail labels them. */
  tabs: Array<{ id: PackageEditorTab; label: string }>;
  /** The line under the open section's heading. */
  descriptions?: Partial<Record<PackageEditorTab, string>>;
  /** Why the reader cannot change it, said above the disabled sections. */
  readOnly?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation(["agents", "settings", "common"]);
  const { activeTab, isPending } = editor;

  // Only when there is something to save, as the files explorer's bar is.
  const footer = !readOnly && (editor.isDirty || isPending) && (
    <div className="bg-background border-border sticky bottom-0 z-10 flex min-h-16 items-center gap-3 border-t px-6 py-3 max-lg:flex-col max-lg:items-stretch">
      <span className="text-muted-foreground text-sm">{t("unsaved.title", { ns: "common" })}</span>
      <div className="ml-auto flex items-center gap-2 max-lg:ml-0 max-lg:w-full">
        <Button
          variant="outline"
          type="button"
          onClick={editor.discard}
          disabled={isPending}
          className="max-lg:flex-1"
        >
          {t("editor.discardChanges")}
        </Button>
        <PendingButton
          type="button"
          onClick={editor.submit}
          pending={isPending}
          className="max-lg:flex-1"
        >
          {t("btn.save")}
        </PendingButton>
      </div>
    </div>
  );
  return (
    <div className="flex min-h-full flex-col">
      <div className="flex flex-1 flex-col gap-4 p-6">
        <SettingsHeading
          title={tabs.find((tab) => tab.id === activeTab)?.label}
          description={descriptions?.[activeTab]}
          className="mb-2"
        />
        {readOnly}
        {editor.error && (
          <Alert variant="destructive">
            <AlertDescription>{editor.error}</AlertDescription>
          </Alert>
        )}
        <div inert={isPending} aria-busy={isPending} className="flex flex-col gap-4">
          {readOnly ? (
            <fieldset disabled className="flex min-w-0 flex-col gap-4">
              {children}
            </fieldset>
          ) : (
            children
          )}
          <UnsavedChangesModal blocker={editor.blocker} onSaveDraft={editor.saveDraft} />
        </div>
      </div>
      {footer}
    </div>
  );
}
