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
  const { t } = useTranslation("settings");
  const list = useScopeSets(target.packageId, target.authKey);
  const sets = list.data ?? [];
  if (!list.isLoading && !list.error && sets.length === 0) return null;
  const id = `connect-scopes-set-${target.authKey}`;

  return (
    <ScopeGroup legend={t("integration.scopeSets.title")} data-testid={id}>
      {list.isLoading ? (
        <TextSkeleton lines={2} />
      ) : list.error ? (
        <p className="text-destructive text-xs" data-testid={`${id}-error`}>
          {errorMessage(list.error)}
        </p>
      ) : (
        sets.map((set) => {
          const source = scopeSetSource(target.choice, set);
          const labels = scopeLabels(target.manifest, target.authKey, source.scopes);
          return (
            <CheckboxField
              key={set.id}
              id={`${id}-${set.id}`}
              label={set.name}
              description={[set.description, labels.join(", ")].filter(Boolean).join(" · ")}
              checked={selection.sources.some((s) => s.id === source.id)}
              disabled={labels.length === 0}
              onCheckedChange={() => onChange((prev) => toggleSource(prev, source))}
              data-testid={`${id}-${set.id}`}
            />
          );
        })
      )}
    </ScopeGroup>
  );
}
