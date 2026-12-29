// SPDX-License-Identifier: Apache-2.0

import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Input } from "@appstrate/ui/components/input";
import { FormItem } from "@/components/app-ui/form-item";
import { FormBody } from "./form-modal";
import { Modal } from "./modal";
import { commitRename } from "../lib/commit-rename";

interface RenameProps {
  /** The current name: the field opens on it. */
  value: string;
  placeholder?: string;
  /** The longest name the server takes. */
  maxLength?: number;
  /** Writes the new, trimmed name; a rejection keeps the modal open (the mutation's toast reports it). */
  onSave: (next: string) => void | Promise<void>;
}

/**
 * The form of a rename: one field on the current name, focused with its text selected. Saves on
 * Save or Enter; a blank or unchanged name closes without writing; a refused write stays open.
 */
export function RenameBody({
  value,
  placeholder,
  maxLength,
  onSave,
  onCancel,
  onSaved,
  onPendingChange,
}: RenameProps & {
  onCancel: () => void;
  /** The name was saved, or there was nothing to save. */
  onSaved: () => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const { t } = useTranslation("common");
  const fieldId = useId();
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    onPendingChange?.(true);
    const outcome = await commitRename(draft, value, onSave);
    setSaving(false);
    onPendingChange?.(false);
    if (outcome !== "failed") onSaved();
  };

  return (
    <FormBody onCancel={onCancel} onSubmit={(e) => void submit(e)} isPending={saving}>
      <FormItem id={fieldId} label={t("rename.field")}>
        <Input
          autoFocus
          value={draft}
          disabled={saving}
          placeholder={placeholder}
          maxLength={maxLength}
          onChange={(e) => setDraft(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
        />
      </FormItem>
    </FormBody>
  );
}

/**
 * The app's ONE rename: a row's « Renommer » menu entry opens it. Keep it mounted and drive it
 * with `open`: the body remounts at each opening, so it starts on the stored name.
 */
export function RenameModal({
  open,
  onClose,
  title,
  ...rename
}: RenameProps & { open: boolean; onClose: () => void; title: string }) {
  const [pending, setPending] = useState(false);
  return (
    <Modal open={open} onClose={onClose} preventClose={pending} title={title}>
      <RenameBody {...rename} onCancel={onClose} onSaved={onClose} onPendingChange={setPending} />
    </Modal>
  );
}
