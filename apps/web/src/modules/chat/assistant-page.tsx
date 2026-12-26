// SPDX-License-Identifier: Apache-2.0

/**
 * My assistant: what the reader's own assistant is told, loads, remembers and may use while they
 * are away. A page of the Studio, the same from every space.
 */

import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Bot, EyeOff, GitFork, MessageSquarePlus, Trash2, Wrench } from "lucide-react";
import { reconcileModelGenerationSettings } from "@appstrate/core/model-generation";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import { Switch } from "@appstrate/ui/components/switch";
import { Textarea } from "@appstrate/ui/components/textarea";
import { ResourcePicker, type CatalogItem } from "../../components/agent-editor/resource-section";
import { PendingButton } from "../../components/app-ui/pending-button";
import { DataTable, type DataColumn } from "../../components/data-table";
import { DeleteAssistantModal } from "../../components/delete-assistant-modal";
import { AssistantBodySkeleton } from "../../components/loading-skeletons";
import { ModelGenerationFields } from "../../components/model-generation-fields";
import { ModelSelect } from "../../components/model-select";
import { usePackageFork } from "../../components/package-detail/use-package-fork";
import { PageActionsMenu } from "../../components/page-actions-menu";
import { PageHeader } from "../../components/page-header";
import { EmptyState } from "../../components/page-states";
import { RetryAlert } from "../../components/retry-alert";
import { RoleLimitNotice } from "../../components/role-limit-notice";
import { rowActionsColumn } from "../../components/row-actions-column";
import { ManualSave } from "../../components/settings/manual-save";
import { SaveFeedback } from "../../components/settings/save-feedback";
import { SettingRow, SettingsGroup } from "../../components/settings/setting-row";
import { SpaceNameOf } from "../../components/space-name";
import { CellText } from "../../components/table-cells";
import { deedEntry } from "../../components/space-deed";
import { TableRowActions } from "../../components/table-row-actions";
import {
  useAssistant,
  useAssistantAccess,
  useDeleteAssistant,
  useOpenAssistant,
  useUpdateAssistant,
  type Assistant,
} from "../../hooks/use-assistant";
import { useModels } from "../../hooks/use-models";
import { usePackageList } from "../../hooks/use-packages";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import { useChatPath } from "../../hooks/use-scope";
import { useSettingDraft } from "../../hooks/use-setting-draft";
import { usePackagePagePath } from "../../hooks/use-sheet-opens";
import { definitionUpdate, modelChoiceOf } from "../../lib/assistant-definition";
import { errorMessage } from "../../lib/mutation-error";
import { isModelPinUnavailable } from "../../lib/model-selectability";
import { inheritOptionLabel } from "../../lib/setting-level";
import { AssistantAway } from "./assistant-away";
import { AssistantMemories } from "./assistant-memories";

/** The server's own (`updateAssistantBody`). */
const MAX_INSTRUCTIONS = 20_000;
const MAX_SKILLS = 50;

export function AssistantPage() {
  const access = useAssistantAccess();
  const { data, error, refetch } = useAssistant();
  const { mutate: create, error: refused, isPending: creating } = useOpenAssistant();
  const deletion = useDeleteAssistant();
  const [shown, setShown] = useState<Assistant>();
  if (data && data !== shown) setShown(data);
  // Deleted from here, it is not made again while the page leaves.
  const missing =
    access === "granted" && data === null && !deletion.isPending && !deletion.isSuccess;
  // Deleted elsewhere under the reader's eyes: what they wrote stays, and they ask for a new one.
  const gone = missing ? shown : undefined;
  const first = missing && !gone;
  useEffect(() => {
    if (first) create();
  }, [first, create]);
  const assistant = data ?? undefined;
  return (
    <div>
      <AssistantHeader
        assistant={access === "granted" ? assistant : undefined}
        deletion={deletion}
      />
      <AssistantBody
        access={access}
        assistant={assistant ?? gone}
        gone={gone && { creating, create, refused }}
        error={missing ? refused : error}
        onRetry={() => (missing ? create() : void refetch())}
      />
    </div>
  );
}

/** The assistant on screen is no more: how to have another. */
interface Gone {
  creating: boolean;
  create: () => void;
  refused: unknown;
}

function AssistantBody({
  access,
  assistant,
  gone,
  error,
  onRetry,
}: {
  access: ReturnType<typeof useAssistantAccess>;
  assistant: Assistant | undefined;
  gone: Gone | undefined;
  error: unknown;
  onRetry: () => void;
}) {
  const { t } = useTranslation("chat");
  if (access === "preview") return <EmptyState icon={EyeOff} message={t("assistant.previewed")} />;
  if (access === "refused") {
    return (
      <RoleLimitNotice refusal={{ refusal: "chat:assistant.roleLimit", needs: ["chat:write"] }} />
    );
  }
  if (assistant) return <AssistantSettings assistant={assistant} gone={gone} />;
  return error ? (
    <RetryAlert message={errorMessage(error)} onRetry={onRetry} />
  ) : (
    <AssistantBodySkeleton />
  );
}

function AssistantHeader({
  assistant,
  deletion,
}: {
  assistant: Assistant | undefined;
  deletion: ReturnType<typeof useDeleteAssistant>;
}) {
  const { t } = useTranslation(["chat", "common", "agents"]);
  const chat = useChatPath();
  const packagePage = usePackagePagePath();
  const grants = useRowSpaceGrants();
  const [deleting, setDeleting] = useState(false);
  const agentPage = assistant && packagePage("agent", assistant.id, assistant.spaceId);
  const fork = usePackageFork(
    assistant?.id ?? "",
    "agent",
    assistant && { name: t("assistant.title"), spaceId: assistant.spaceId },
  );
  return (
    <>
      <PageHeader
        variant="collection"
        title={t("assistant.title")}
        breadcrumbs={[{ label: t("assistant.title") }]}
        actions={
          assistant && (
            <PageActionsMenu
              primary={{
                id: "discuss",
                label: t("assistant.discuss"),
                icon: MessageSquarePlus,
                to: chat(),
              }}
              actions={[
                {
                  id: "agent-page",
                  label: t("assistant.agentPage"),
                  icon: Bot,
                  to: agentPage ?? undefined,
                  hidden: !agentPage,
                },
                {
                  id: "fork",
                  label: t("agents:fork.button"),
                  icon: GitFork,
                  ...deedEntry(fork.deed),
                },
                {
                  id: "delete",
                  label: t("common:btn.delete"),
                  icon: Trash2,
                  destructive: true,
                  hidden: !grants(assistant.spaceId, "agents:delete"),
                  onSelect: () => setDeleting(true),
                },
              ]}
            />
          )
        }
      />
      {fork.modal}
      <DeleteAssistantModal
        assistant={assistant}
        deletion={deletion}
        open={deleting}
        onClose={() => setDeleting(false)}
      />
    </>
  );
}

function AssistantSettings({ assistant, gone }: { assistant: Assistant; gone: Gone | undefined }) {
  const { t } = useTranslation("chat");
  return (
    <>
      {gone && (
        <Alert
          variant="warning"
          className="mb-6"
          action={
            <PendingButton
              size="sm"
              variant="outline"
              pending={gone.creating}
              onClick={gone.create}
            >
              {t("assistant.goneCreate")}
            </PendingButton>
          }
        >
          <AlertDescription>{t("assistant.gone")}</AlertDescription>
          {gone.refused != null && (
            <AlertDescription>{errorMessage(gone.refused)}</AlertDescription>
          )}
        </Alert>
      )}
      <AssistantDefinition assistant={assistant} saveDisabled={gone !== undefined} />
      {!gone && (
        <>
          <AssistantSkills assistant={assistant} />
          <MemorySection assistant={assistant} />
          <AssistantAway assistant={assistant} />
        </>
      )}
    </>
  );
}

/**
 * Saved together, on demand, each only where the reader changed it: another tab's change of the
 * other one stays.
 */
function AssistantDefinition({
  assistant,
  saveDisabled,
}: {
  assistant: Assistant;
  saveDisabled: boolean;
}) {
  const { t } = useTranslation(["chat", "settings", "agents"]);
  const update = useUpdateAssistant();
  const { data: models = [] } = useModels();
  const told = useSettingDraft(assistant.instructions);
  const choice = useSettingDraft(modelChoiceOf(assistant));
  const instructions = told.value;
  const { model_id, generation } = choice.value;
  const changedElsewhere = (
    <span className="text-warning block">{t("assistant.changedElsewhere")}</span>
  );
  const byDefault = models.find((model) => model.is_default);
  const modelOf = (id: string | null) =>
    id === null ? byDefault : models.find((model) => model.id === id);
  const written = instructions.trim().length > 0;
  return (
    <div className="mb-8">
      <SettingsGroup className="mb-2">
        <SettingRow
          label={t("assistant.instructions")}
          note={
            (!written || told.overtaken) && (
              <>
                {!written && t("assistant.instructionsRequired")}
                {told.overtaken && changedElsewhere}
              </>
            )
          }
        >
          {(labelId) => (
            <Textarea
              aria-labelledby={labelId}
              aria-invalid={!written}
              value={instructions}
              maxLength={MAX_INSTRUCTIONS}
              rows={8}
              className="max-h-[60dvh]"
              onChange={(event) => told.set(event.target.value)}
            />
          )}
        </SettingRow>
        <SettingRow
          label={t("assistant.model")}
          description={
            isModelPinUnavailable(models, model_id) && (
              <span className="text-warning">{t("assistant.modelUnavailable")}</span>
            )
          }
          note={choice.overtaken && changedElsewhere}
        >
          <ModelSelect
            models={models}
            value={model_id}
            inherit={{
              label: inheritOptionLabel(t, "organization", byDefault?.label ?? null),
              modelId: byDefault?.id ?? null,
            }}
            onChange={(id) =>
              choice.set((previous) => ({
                model_id: id,
                generation:
                  previous.generation &&
                  reconcileModelGenerationSettings(previous.generation, modelOf(id)?.generation),
              }))
            }
          />
        </SettingRow>
        <ModelGenerationFields
          model={modelOf(model_id)}
          value={generation ?? {}}
          onChange={(next) => choice.set((previous) => ({ ...previous, generation: next }))}
        />
      </SettingsGroup>
      <ManualSave
        dirty={told.dirty || choice.dirty}
        saveDisabled={!written || saveDisabled}
        onDiscard={() => {
          told.reset();
          choice.reset();
        }}
        onSave={async () => {
          const saved = await update.mutateAsync(definitionUpdate(assistant, told, choice));
          told.accept(instructions, saved.instructions);
          choice.accept(choice.value, modelChoiceOf(saved));
        }}
      />
    </div>
  );
}

type Skill = Assistant["skills"][number];

/** Applied one by one, as soon as picked. */
function AssistantSkills({ assistant }: { assistant: Assistant }) {
  const { t } = useTranslation(["chat", "common"]);
  const update = useUpdateAssistant();
  const [picking, setPicking] = useState(false);
  const { skills } = assistant;
  const ids = skills.map(({ id }) => id);
  const columns: DataColumn<Skill>[] = [
    {
      id: "name",
      header: t("assistant.skillName"),
      width: 160,
      elastic: true,
      cell: ({ display_name }) => (
        <CellText strong title={display_name}>
          {display_name}
        </CellText>
      ),
    },
    {
      id: "space",
      header: t("assistant.skillSpace"),
      width: 180,
      narrowWidth: 120,
      cell: ({ home_space_id }) => (
        <SpaceNameOf
          spaceId={home_space_id}
          fallback={<CellText>{t("assistant.skillSpaceUnknown")}</CellText>}
          className="text-muted-foreground"
        />
      ),
    },
    rowActionsColumn<Skill>(({ id, display_name }) => (
      <TableRowActions
        menuLabel={t("assistant.rowActions", { name: display_name })}
        actions={[
          {
            id: "remove",
            label: t("common:btn.remove"),
            icon: Trash2,
            destructive: true,
            disabled: update.isPending,
            onSelect: () => update.mutate({ skills: ids.filter((other) => other !== id) }),
          },
        ]}
      />
    )),
  ];
  return (
    <Section
      title={t("assistant.skills")}
      status={
        <SaveFeedback
          pending={update.isPending}
          success={update.isSuccess}
          error={update.isError}
        />
      }
      action={
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-sm:h-10"
          disabled={update.isPending || skills.length >= MAX_SKILLS}
          onClick={() => setPicking(true)}
        >
          {t("common:btn.add")}
        </Button>
      }
    >
      <DataTable
        tableId="assistant-skills"
        label={t("assistant.skills")}
        columns={columns}
        rows={skills}
        rowKey={({ id }) => id}
        empty={<EmptyState icon={Wrench} message={t("assistant.skillsEmpty")} compact />}
      />
      {picking && (
        <SkillPicker
          taken={ids}
          onClose={() => setPicking(false)}
          onAdd={(added) => {
            setPicking(false);
            update.mutate({ skills: [...ids, ...added].slice(0, MAX_SKILLS) });
          }}
        />
      )}
    </Section>
  );
}

const NO_ITEMS: CatalogItem[] = [];

/** Reads the skills of every space the reader reaches, once opened. */
function SkillPicker({
  taken,
  onClose,
  onAdd,
}: {
  taken: readonly string[];
  onClose: () => void;
  onAdd: (ids: string[]) => void;
}) {
  const { t } = useTranslation("chat");
  const { data = NO_ITEMS, isLoading, error } = usePackageList("skill", true);
  return (
    <ResourcePicker
      title={t("assistant.skillsAdd")}
      items={data.filter(({ id }) => !taken.includes(id))}
      isLoading={isLoading}
      error={error}
      noMatch={t("assistant.skillsNoMatch")}
      onClose={onClose}
      onAdd={onAdd}
    />
  );
}

function MemorySection({ assistant }: { assistant: Assistant }) {
  const { t } = useTranslation("chat");
  const update = useUpdateAssistant();
  const enabled = assistant.memory_enabled;
  return (
    <Section title={t("assistant.memory")}>
      <SettingRow
        variant="toggle"
        label={t("assistant.memorySwitch")}
        description={enabled ? undefined : t("assistant.memoryOff")}
        className="pb-4"
        status={
          <SaveFeedback
            pending={update.isPending}
            success={update.isSuccess}
            error={update.isError}
          />
        }
      >
        {(labelId) => (
          <Switch
            aria-labelledby={labelId}
            checked={enabled}
            disabled={update.isPending}
            onCheckedChange={(memory_enabled) => update.mutate({ memory_enabled })}
          />
        )}
      </SettingRow>
      <AssistantMemories assistantId={assistant.id} spaceId={assistant.spaceId} enabled={enabled} />
    </Section>
  );
}

function Section({
  title,
  status,
  action,
  children,
}: {
  title: string;
  status?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="mb-10">
      <div className="mb-3 flex min-h-8 items-center gap-3">
        <h2 className="text-base font-semibold">{title}</h2>
        {status}
        {action && <div className="ml-auto">{action}</div>}
      </div>
      {children}
    </section>
  );
}
