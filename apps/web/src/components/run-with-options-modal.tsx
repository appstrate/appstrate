// SPDX-License-Identifier: Apache-2.0

import { defaultRunVersion, VERSION_DRAFT, VERSION_PUBLISHED } from "../lib/version-selector";
import { Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SchemaWrapper } from "@appstrate/core/form";
import { LaunchForm } from "./launch-form";
import { launchInput, storedInputValues } from "../lib/agent-input";
import { launchDraftKey, launchFromForm, type LaunchContent } from "../lib/run-launch";
import { RunOverridesPanel } from "./run-overrides-panel";
import { withConnectionOverride } from "../lib/connection-set";
import type { RunOverridesValue } from "../lib/schedule-payload";
import { AgentVersionField } from "./package-version-select";
import { DependencyOverridesSection } from "./dependency-overrides-section";
import { useScheduleFormDeps } from "../hooks/use-schedules";
import type { AgentDetail } from "@appstrate/shared-types";

/**
 * Everything the modal collects, mapped onto a launch by `launchFromOptions`:
 * `version` rides the `?version=` query; `overrides` carries the
 * schedule-shaped delta for model / connections (reused from
 * `RunOverridesPanel`); `dependencyOverrides` the per-skill
 * `dependency_overrides` map. Defaults across the board mirror plain "Lancer".
 */
export interface RunWithOptionsSubmit extends LaunchContent {
  version: string;
  overrides: RunOverridesValue;
  /**
   * The integrations `version` declares, which the connection picks are narrowed to: one made
   * under another version may name an integration this one lacks. `undefined` while that
   * version's detail loads.
   */
  declaredIntegrations: readonly string[] | undefined;
  dependencyOverrides: Record<string, string>;
}

interface RunWithOptionsModalProps {
  open: boolean;
  onClose: () => void;
  agent: AgentDetail;
  /** Where it launches. */
  spaceId: string;
  onSubmit: (payload: RunWithOptionsSubmit) => void;
  isPending?: boolean;
}

/**
 * "Run with options" — the advanced run launcher. Surfaces every per-run
 * override the run API accepts (message, input, version, model, connection
 * overrides, and per-skill dependency overrides), so the dashboard reaches
 * parity with a hand-built run POST. Composed from existing pieces: `LaunchForm` (as in
 * `RunModal`), `RunOverridesPanel` (the schedule editor's override surface), and the per-skill
 * `DependencyOverridesSection`.
 */
export function RunWithOptionsModal({ open, ...props }: RunWithOptionsModalProps) {
  if (!open) return null;
  return (
    // The words of the box load with it: the page stays drawn meanwhile.
    <Suspense fallback={null}>
      <RunWithOptionsForm {...props} />
    </Suspense>
  );
}

/** Mounted afresh at each opening, so the fields seed from the agent again. */
function RunWithOptionsForm({
  onClose,
  agent,
  spaceId,
  onSubmit,
  isPending,
}: Omit<RunWithOptionsModalProps, "open">) {
  const { t } = useTranslation(["agents"]);
  // Seeded from the STORED values only (the space's, else the organization's) — they do not
  // move with the version pick. Author `default`s deliberately stay out: they
  // belong to the selected version's schema, and seeding the draft's here would
  // send them as caller input (the top precedence layer) for whatever version
  // the user later selects. The version-pinned wrapper supplies its own.
  const stored = launchInput(agent.input);
  const name = agent.display_name ?? agent.id;
  const [inputData, setInputData] = useState<Record<string, unknown>>(() =>
    storedInputValues(stored),
  );
  // Draft is the author's working copy and the server refuses it to anyone who
  // cannot WRITE the package in its home (403 `draft_not_writable`), so the
  // modal neither defaults to it nor offers it outside that circle. Everyone
  // else starts on the latest published version — the same thing an omitted
  // selector resolves to, said explicitly because a `<Select>` needs a value.
  const [picked, setPicked] = useState<string>();
  const version = picked ?? defaultRunVersion(agent.home_writable) ?? VERSION_PUBLISHED;
  const [overrides, setOverrides] = useState<RunOverridesValue>({});
  const [dependencyOverrides, setDependencyOverrides] = useState<Record<string, string>>({});
  // Deps follow the selected version: the input / integrations / skills
  // the modal renders match what the run will execute, not the draft.
  const { deps, error } = useScheduleFormDeps(agent.id, version);
  // While the version picked is read, the box stays as it was.
  const [takes, setTakes] = useState(agent.message);
  if (deps && deps.message !== takes) setTakes(deps.message);

  // Version-pinned input wrapper / skills (fall back to the draft the parent
  // passed while the version-aware detail is still loading).
  const inputWrapper: SchemaWrapper = deps?.inputWrapper ?? stored;
  // The fallback is the WIRE shape, so `home_writable` is renamed here rather
  // than left absent — an absent one silently hides the draft option for the
  // one render before the version-aware detail lands.
  const skills =
    deps?.skills ??
    (agent.dependencies.skills ?? []).map((s) => ({
      id: s.id,
      homeWritable: s.home_writable,
      ...(s.version ? { version: s.version } : {}),
      ...(s.name ? { name: s.name } : {}),
    }));

  return (
    <LaunchForm
      title={t("run.options.title", { name })}
      onClose={onClose}
      isPending={isPending}
      agentName={name}
      packageId={agent.id}
      version={deps?.version}
      spaceId={spaceId}
      draftKey={launchDraftKey(agent.id, spaceId)}
      takes={takes}
      isRead={!!deps || !!error}
      parameters={{
        wrapper: inputWrapper,
        settings: stored,
        value: inputData,
        onChange: setInputData,
      }}
      // What a version just picked asks for leaves the focus on its select.
      autoFocus={!picked}
      onLaunch={(message) =>
        onSubmit({
          ...launchFromForm(
            { wrapper: inputWrapper, settings: stored },
            { message, values: inputData },
          ),
          version,
          overrides,
          declaredIntegrations: deps?.agentIntegrations.map((i) => i.id),
          dependencyOverrides,
        })
      }
    >
      {/* Run version — a run has no schedule-style "inherit" to defer to, so
          the single leading option is whatever this caller's default is:
          the working copy for an author, the latest published version for
          everyone else. Any other published version is an explicit pick,
          applied verbatim. */}
      <AgentVersionField
        packageId={agent.id}
        label={t("run.overrides.versionLabel")}
        value={version}
        onChange={setPicked}
        leadingOptions={[
          agent.home_writable
            ? { value: VERSION_DRAFT, label: t("run.overrides.versionDraft") }
            : { value: VERSION_PUBLISHED, label: t("run.overrides.versionPublished") },
        ]}
      />

      {deps && (
        <RunOverridesPanel
          packageId={agent.id}
          persistedModelId={deps.persistedModelId}
          persistedGenerationConfig={deps.persistedGenerationConfig}
          agentIntegrations={deps.agentIntegrations}
          value={overrides}
          onChange={setOverrides}
          onConnectionPick={(integrationId, connectionIds) =>
            setOverrides((prev) => withConnectionOverride(prev, integrationId, connectionIds))
          }
          version={version}
        />
      )}

      <DependencyOverridesSection
        skills={skills}
        value={dependencyOverrides}
        onChange={setDependencyOverrides}
      />
    </LaunchForm>
  );
}
