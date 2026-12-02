// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { CheckboxField } from "@/components/app-ui/checkbox-field";
import { useScopeSets } from "../../hooks/use-scope-sets";
import { errorMessage } from "../../lib/mutation-error";
import {
  scopeSetSource,
  toggleSource,
  type ScopeSelection,
  type ScopeTarget,
} from "./connect-scope-choice";
import { scopeLabels } from "../integration-connect/scope-labels";
import { TextSkeleton } from "../loading-skeletons";
import { ScopeGroup } from "./scope-group";

/** One permission set of the list: what ticking it requests. */
interface ScopeSetRow {
  id: string;
  name: string;
  description: string | null;
  /** Labels of the scopes ticking it requests; none when the integration no longer offers any. */
  labels: string[];
  checked: boolean;
}

/**
 * The organization's permission sets for this auth. Ticking one ticks the scopes it holds that
 * the dialog can still offer; unticking it unticks what it alone brought. A suggestion: the
 * person can still change every scope by hand.
 */
export function ScopeSetGroup({
  selection,
  onChange,
  ...target
}: ScopeTarget & {
  selection: ScopeSelection;
  onChange: (update: (prev: ScopeSelection) => ScopeSelection) => void;
}) {
  const list = useScopeSets(target.packageId, target.authKey);
  const sets = list.data ?? [];
  const rows = sets.map((set): ScopeSetRow => {
    const source = scopeSetSource(target.choice, set);
    return {
      id: set.id,
      name: set.name,
      description: set.description,
      labels: scopeLabels(target.manifest, target.authKey, source.scopes),
      checked: selection.sources.some((s) => s.id === source.id),
    };
  });

  return (
    <ScopeSetList
      authKey={target.authKey}
      list={list}
      rows={rows}
      onToggle={(id) => {
        const set = sets.find((s) => s.id === id);
        if (set) onChange((prev) => toggleSource(prev, scopeSetSource(target.choice, set)));
      }}
    />
  );
}

/** The group's view: one checkbox per set, saying what it requests. */
export function ScopeSetList({
  authKey,
  list,
  rows,
  onToggle,
}: {
  authKey: string;
  list: { isLoading: boolean; error: unknown };
  rows: ScopeSetRow[];
  onToggle: (scopeSetId: string) => void;
}) {
  const { t } = useTranslation("settings");
  if (!list.isLoading && !list.error && rows.length === 0) return null;
  const id = `connect-scopes-set-${authKey}`;

  return (
    <ScopeGroup legend={t("integration.auth.scopeChoice.groupScopeSets")} data-testid={id}>
      {list.isLoading ? (
        <TextSkeleton lines={2} />
      ) : list.error ? (
        <p className="text-destructive text-xs" data-testid={`${id}-error`}>
          {errorMessage(list.error)}
        </p>
      ) : (
        rows.map((row) => (
          <CheckboxField
            key={row.id}
            id={`${id}-${row.id}`}
            label={row.name}
            description={[row.description, row.labels.join(", ")].filter(Boolean).join(" · ")}
            checked={row.checked}
            disabled={row.labels.length === 0}
            onCheckedChange={() => onToggle(row.id)}
            data-testid={`${id}-${row.id}`}
          />
        ))
      )}
    </ScopeGroup>
  );
}
