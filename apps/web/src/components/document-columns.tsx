// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { formatBytes } from "../lib/format-bytes";
import type { FileDto } from "../hooks/use-files";
import { mimeKind } from "../lib/files";
import type { DataColumn } from "./data-table";
import { DocumentRowActions } from "./document-row-actions";
import { ExpiryBadge } from "./file-badges";
import { FILE_ROW_MEDIA, FileRowMedia } from "./file-tile";
import { rowActionsColumn } from "./row-actions-column";
import { SpaceNameOf } from "./space-name";
import { CellDate, CellIdentity, CellPlaceholder } from "./table-cells";

export function useDocumentColumns({
  pendingKeepId,
  showRunLink,
  onDownload,
  onKeep,
  onDelete,
  spanning = false,
}: {
  pendingKeepId: string | null;
  showRunLink?: (doc: FileDto) => boolean;
  onDownload: (doc: FileDto) => void;
  onKeep: (doc: FileDto) => void;
  onDelete: (doc: FileDto) => void;
  /** The list spans several spaces: each row names its own. */
  spanning?: boolean;
}): DataColumn<FileDto>[] {
  const { t } = useTranslation(["files", "common"]);

  return [
    {
      id: "name",
      header: t("column.name"),
      width: 188,
      elastic: true,
      placeholder: <CellPlaceholder icon={FILE_ROW_MEDIA} twoLines />,
      cell: (doc) => (
        <CellIdentity
          media={<FileRowMedia file={doc} />}
          name={doc.name}
          detail={[
            t(`type.${mimeKind(doc.mime)}`),
            formatBytes(doc.size),
            t(`purpose.${doc.purpose}`),
          ]}
          detailNodes={spanning ? [<SpaceNameOf key="space" spaceId={doc.spaceId} />] : undefined}
        />
      ),
    },
    {
      id: "created",
      header: t("column.created"),
      // « 15/12/2026 09:17 » needs ~132px of xs text; 140 like the other date-and-time columns.
      width: 140,
      align: "end",
      cell: (doc) => <CellDate value={doc.createdAt} granularity="datetime" />,
    },
    {
      id: "retention",
      header: t("column.retention"),
      // The uppercase « CONSERVATION » header with its padding.
      width: 128,
      cell: (doc) => (
        <span className="text-xs">
          {doc.expiresAt ? (
            <ExpiryBadge expiresAt={doc.expiresAt} />
          ) : (
            <span className="text-muted-foreground">{t("retention.permanent")}</span>
          )}
        </span>
      ),
    },
    rowActionsColumn((doc) => (
      <DocumentRowActions
        doc={doc}
        isPending={pendingKeepId === doc.id}
        showRunLink={showRunLink?.(doc)}
        onDownload={onDownload}
        onKeep={onKeep}
        onDelete={onDelete}
      />
    )),
  ];
}
