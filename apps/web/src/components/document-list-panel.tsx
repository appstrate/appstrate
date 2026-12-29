// SPDX-License-Identifier: Apache-2.0

/**
 * Shared documents panel — loading/error/empty states, the three bodies
 * (table, cards, compact list), and the delete confirmation. Used by the
 * gallery page and the run page. Data fetching and pagination stay with the
 * caller; this component is fed an already-resolved list. A file opens on its
 * one page, the reader (`/o/:org/s/:space/files/:fileId`), from every list and every space:
 * download, keep and delete gating live here since they are identical on every
 * surface.
 */

import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { FileText } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { useDeleteFile, useFileDownload, useKeepFile, type FileDto } from "../hooks/use-files";
import { EmptyState, NoMatchState } from "./page-states";
import { CardGrid } from "./card-grid";
import { FileTile, FileTileSkeleton } from "./file-tile";
import { ItemList } from "./item-list";
import { DataTable } from "./data-table";
import type { ColumnMenuSpec } from "./list-toolbar";
import { useDocumentColumns } from "./document-columns";
import { DocumentRowActions } from "./document-row-actions";
import { ConfirmModal } from "./confirm-modal";
import { useColumnVisibility } from "../stores/column-visibility-store";
import { useStudioScope, useCurrentOrgId } from "../hooks/use-scope";
import { fileContextHeader, fileReaderPath, ownFileContext } from "../lib/file-link";
import { plainPress } from "@appstrate/ui/row-click";

export function DocumentListPanel({
  documents,
  isLoading,
  error,
  empty,
  showRunLink,
  footer,
  display = "table",
  toolbar,
  tableLabel,
  spanning = false,
  onOpen,
}: {
  documents: FileDto[];
  isLoading: boolean;
  error: unknown;
  /** `onReset` marks a filtered list that found nothing: the state offers to clear the filters. */
  empty: { message: string; hint?: string; compact?: boolean; onReset?: () => void };
  /** Whether a row links to the run that produced it (the gallery's). */
  showRunLink?: (doc: FileDto) => boolean;
  /** Rendered after the list: the gallery's load-more footer, a run's truncation notice. */
  footer?: ReactNode;
  /** The gallery offers cards or table; run surfaces keep their table or compact list. */
  display?: "cards" | "table" | "compact";
  /** Apparatus owned by the caller, built from the table's real columns. */
  toolbar?: (context: { columns: ColumnMenuSpec }) => ReactNode;
  tableLabel?: string;
  /** The list spans several spaces: each row names its own. */
  spanning?: boolean;
  /**
   * What a plain press on a row of the table or of the compact list does in place of going to the
   * reader, whose address the row keeps.
   */
  onOpen?: ((doc: FileDto) => void) | undefined;
}) {
  const { t } = useTranslation("files");
  const download = useFileDownload();
  const deleteDoc = useDeleteFile();
  const keepDoc = useKeepFile();
  const [pendingDelete, setPendingDelete] = useState<FileDto | null>(null);
  const orgId = useCurrentOrgId();
  const scope = useStudioScope();

  // A file is downloaded, kept and deleted in its own space, named on the request, without
  // switching. Its `capabilities` are already its space's: the server judges each row by the
  // grant of the row's space.
  const contextOf = (doc: FileDto) => ownFileContext(doc.spaceId, orgId);
  // Every file opens on the reader, in the scope the list is read in (« Tous les espaces » finds
  // the file's own space).
  const readerHref = (doc: FileDto) =>
    scope && doc.capabilities.preview ? fileReaderPath(scope, doc.id) : undefined;

  // Wire the delete/keep handlers unconditionally — per-document visibility is
  // driven by the server-computed `capabilities` (delete/keep) inside the tile,
  // not a client-side role guess. The server still enforces the real rule.
  const onDelete = (doc: FileDto) => setPendingDelete(doc);

  // Keep ("pin") — clears the document's expiry.
  const onKeep = (doc: FileDto) =>
    keepDoc.mutate({
      params: { path: { id: doc.id }, header: fileContextHeader(contextOf(doc)) },
    });

  const confirmDelete = () => {
    if (!pendingDelete) return;
    const id = pendingDelete.id;
    deleteDoc.mutate(
      { params: { path: { id }, header: fileContextHeader(contextOf(pendingDelete)) } },
      {
        onSuccess: () => setPendingDelete(null),
      },
    );
  };

  const pendingKeepId = keepDoc.isPending ? (keepDoc.variables?.params.path.id ?? null) : null;
  const onDownload = (doc: FileDto) => void download(doc.id, doc.name, contextOf(doc));
  const allColumns = useDocumentColumns({
    pendingKeepId,
    showRunLink,
    onDownload,
    onKeep,
    onDelete,
    spanning,
  });
  const { columns, menu } = useColumnVisibility("documents", allColumns);
  const emptyState = empty.onReset ? (
    <NoMatchState message={empty.message} onReset={empty.onReset} />
  ) : (
    <EmptyState message={empty.message} hint={empty.hint} compact={empty.compact} icon={FileText} />
  );

  return (
    <>
      {toolbar?.({ columns: menu })}

      <div className="flex flex-col gap-3">
        {display === "cards" ? (
          <CardGrid
            items={documents}
            itemKey={(doc) => doc.id}
            min="12rem"
            placeholder={<FileTileSkeleton />}
            isLoading={isLoading && documents.length === 0}
            failure={error}
            empty={emptyState}
            renderCard={(doc) => (
              <FileTile
                file={doc}
                isKeepPending={pendingKeepId === doc.id}
                showRunLink={showRunLink?.(doc)}
                showSpace={spanning}
                href={readerHref(doc)}
                onDownload={onDownload}
                onKeep={onKeep}
                onDelete={onDelete}
              />
            )}
          />
        ) : display === "compact" ? (
          <ItemList
            items={documents}
            itemKey={(doc) => doc.id}
            isLoading={isLoading && documents.length === 0}
            failure={error}
            empty={emptyState}
            renderItem={(doc) => {
              const href = readerHref(doc);
              const name = "min-w-0 flex-1 truncate text-sm";
              return (
                <div
                  className={cn(
                    "desktop-pointer:min-h-0 relative flex min-h-11 min-w-0 items-center gap-2 rounded-md border px-3 py-1.5",
                    href && "hover:bg-muted/50 transition-colors",
                  )}
                >
                  {href ? (
                    <Link
                      to={href}
                      onClick={onOpen && plainPress(() => onOpen(doc))}
                      title={doc.name}
                      className={cn(
                        name,
                        "after:absolute after:inset-0 after:rounded-md focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-(--color-ring)",
                      )}
                    >
                      {doc.name}
                    </Link>
                  ) : (
                    <span className={name} title={doc.name}>
                      {doc.name}
                    </span>
                  )}
                  <DocumentRowActions
                    doc={doc}
                    isPending={pendingKeepId === doc.id}
                    showRunLink={showRunLink?.(doc)}
                    onDownload={onDownload}
                    onKeep={onKeep}
                    onDelete={onDelete}
                  />
                </div>
              );
            }}
          />
        ) : (
          <DataTable
            tableId="documents"
            label={tableLabel ?? t("tableLabel")}
            columns={columns}
            rows={documents}
            rowKey={(doc) => doc.id}
            rowHref={readerHref}
            rowAction={onOpen}
            rowActionable={(doc) => readerHref(doc) !== undefined}
            rowLabel={(doc) => doc.name}
            isLoading={isLoading && documents.length === 0}
            failure={error}
            empty={emptyState}
          />
        )}
        {footer}
      </div>

      <ConfirmModal
        open={!!pendingDelete}
        onClose={() => setPendingDelete(null)}
        onConfirm={confirmDelete}
        title={t("delete.title")}
        description={t("delete.description", { name: pendingDelete?.name ?? "" })}
        confirmLabel={t("common:btn.delete")}
        isPending={deleteDoc.isPending}
      />
    </>
  );
}
