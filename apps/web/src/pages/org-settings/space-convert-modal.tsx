// SPDX-License-Identifier: Apache-2.0

/**
 * The transfer of an ORPHANED personal space (RBAC spec §3.6) names the team space it becomes: a
 * personal space's stored name is never shown (each reader sees their own words for it), so there
 * is no name to keep, and the conversion writes the one typed here.
 */
import { useTranslation } from "react-i18next";
import { Input } from "@appstrate/ui/components/input";
import { FormItem } from "@/components/app-ui/form-item";
import { FormBody } from "../../components/form-modal";
import { Modal } from "../../components/modal";
import { useAppForm } from "../../hooks/use-app-form";
import { useConvertSpaceToTeam } from "../../hooks/use-spaces";
import { convertToTeamBody } from "../../lib/space-update-body";
import { errorMessage } from "../../lib/mutation-error";

type FormData = { name: string };

type ConvertMutation = ReturnType<typeof useConvertSpaceToTeam>;

/** The form and its footer; the modal owns the frame and the request, whose pending holds it open. */
export function SpaceConvertForm({
  spaceId,
  convert,
  onClose,
}: {
  spaceId: string;
  convert: ConvertMutation;
  onClose: () => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const {
    register,
    handleSubmit,
    setError,
    showError,
    formState: { errors },
  } = useAppForm<FormData>({ defaultValues: { name: "" } });
  const required = t("validation.required", { ns: "common" });

  const onSubmit = (data: FormData) =>
    convert.mutate(
      { params: { path: { id: spaceId } }, body: convertToTeamBody(data.name) },
      {
        onSuccess: onClose,
        onError: (error) => setError("root", { message: errorMessage(error) }),
      },
    );

  return (
    <FormBody
      onCancel={onClose}
      onSubmit={handleSubmit(onSubmit)}
      isPending={convert.isPending}
      submitLabel={t("spaces.personal.convert")}
      submitTestId="space-convert-submit"
      error={errors.root?.message}
    >
      <FormItem
        id="space-convert-name"
        label={t("spaces.nameLabel")}
        error={showError("name") ? errors.name?.message : undefined}
      >
        <Input
          type="text"
          placeholder={t("spaces.namePlaceholder")}
          autoFocus
          {...register("name", {
            required,
            validate: (value) => value.trim() !== "" || required,
          })}
        />
      </FormItem>
    </FormBody>
  );
}

/** Mounted while open: closing abandons the typed name. */
export function SpaceConvertModal({ spaceId, onClose }: { spaceId: string; onClose: () => void }) {
  const { t } = useTranslation("settings");
  const convert = useConvertSpaceToTeam();
  return (
    <Modal
      open
      onClose={onClose}
      preventClose={convert.isPending}
      title={t("spaces.personal.convertTitle")}
      description={t("spaces.personal.convertConfirm")}
    >
      <SpaceConvertForm spaceId={spaceId} convert={convert} onClose={onClose} />
    </Modal>
  );
}
