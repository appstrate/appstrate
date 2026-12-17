// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  fileExpiryInfo,
  fileRunHref,
  featuredRunFile,
  hasListThumbnail,
  LIST_THUMBNAIL_MAX_BYTES,
  producedRunFiles,
  isMarkdownFile,
  isPublishedFileLogEvent,
  localViewableFile,
  mimeKind,
  pinPreviewUrl,
  runFileDirection,
  type FileLike,
} from "../files.ts";
// Not a web helper any more: the shell and the chat module render the same file
// rows and each kept a verbatim copy, so the predicate moved to core (W5). The
// coverage stays here — the web file surfaces are its only in-repo readers.
import { isImageMime } from "@appstrate/core/mime";

function file(overrides: Partial<FileLike>): FileLike {
  return {
    purpose: "agent_output",
    runId: null,
    packageId: null,
    mime: "application/octet-stream",
    ...overrides,
  };
}

/** The run whose page is open, and an earlier run that chained a file into it. */
const RUN = "run_1";
const EARLIER = "run_0";

const SCOPE = { org: "acme", space: "spc_a" } as const;

describe("fileRunHref", () => {
  it("builds the agent run route with literal scope slashes", () => {
    expect(
      fileRunHref(file({ runId: "run_1", packageId: "@acme/writer" }), {
        org: "acme",
        space: "spc_a",
      }),
    ).toBe("/o/acme/s/spc_a/agents/@acme/writer/runs/run_1");
  });

  it("returns undefined without a run or a package id", () => {
    expect(fileRunHref(file({ runId: null, packageId: "@acme/writer" }), SCOPE)).toBeUndefined();
    expect(fileRunHref(file({ runId: "run_1", packageId: null }), SCOPE)).toBeUndefined();
  });
});

describe("fileExpiryInfo", () => {
  const now = Date.UTC(2026, 0, 1, 0, 0, 0);
  const inDays = (d: number) => new Date(now + d * 24 * 60 * 60 * 1000).toISOString();
  const inHours = (h: number) => new Date(now + h * 60 * 60 * 1000).toISOString();

  it("returns null for a permanent or unparseable deadline", () => {
    expect(fileExpiryInfo(null, now)).toBeNull();
    expect(fileExpiryInfo("not-a-date", now)).toBeNull();
  });

  it("buckets a far-off deadline into whole days, not soon", () => {
    const info = fileExpiryInfo(inDays(30), now)!;
    expect(info.days).toBe(30);
    expect(info.soon).toBe(false);
    expect(info.expired).toBe(false);
  });

  it("flags a deadline within the 7-day window as soon", () => {
    const info = fileExpiryInfo(inDays(3), now)!;
    expect(info.days).toBe(3);
    expect(info.soon).toBe(true);
    expect(info.expired).toBe(false);
  });

  it("reports sub-day deadlines in hours", () => {
    const info = fileExpiryInfo(inHours(5), now)!;
    expect(info.days).toBe(0);
    expect(info.hours).toBe(5);
    expect(info.soon).toBe(true);
  });

  it("never reads '0h' for a still-valid sub-hour deadline", () => {
    const info = fileExpiryInfo(new Date(now + 10 * 60 * 1000).toISOString(), now)!;
    expect(info.days).toBe(0);
    expect(info.hours).toBe(1);
    expect(info.expired).toBe(false);
  });

  it("clamps a past deadline to zero and marks it expired", () => {
    const info = fileExpiryInfo(inDays(-2), now)!;
    expect(info.days).toBe(0);
    expect(info.hours).toBe(0);
    expect(info.soon).toBe(true);
    expect(info.expired).toBe(true);
  });
});

describe("isImageMime", () => {
  it("is true only for an image/* mime", () => {
    expect(isImageMime("image/png")).toBe(true);
    expect(isImageMime("image/svg+xml")).toBe(true);
    expect(isImageMime("text/plain")).toBe(false);
    expect(isImageMime(null)).toBe(false);
    expect(isImageMime(undefined)).toBe(false);
    expect(isImageMime("")).toBe(false);
  });
});

describe("hasListThumbnail", () => {
  const image = { mime: "image/png", size: 1024, capabilities: { download: true } };

  it("draws an image the reader may download, up to the cap included", () => {
    expect(hasListThumbnail(image)).toBe(true);
    expect(hasListThumbnail({ ...image, size: LIST_THUMBNAIL_MAX_BYTES })).toBe(true);
  });

  it("keeps the icon past the cap, without the download grant, or for any other type", () => {
    expect(hasListThumbnail({ ...image, size: LIST_THUMBNAIL_MAX_BYTES + 1 })).toBe(false);
    expect(hasListThumbnail({ ...image, capabilities: { download: false } })).toBe(false);
    expect(hasListThumbnail({ ...image, mime: "application/pdf" })).toBe(false);
  });
});

describe("isMarkdownFile", () => {
  it("accepts an explicit text/markdown mime, with or without parameters", () => {
    expect(isMarkdownFile("text/markdown", "notes")).toBe(true);
    expect(isMarkdownFile("text/markdown; charset=utf-8", "notes")).toBe(true);
    expect(isMarkdownFile("TEXT/MARKDOWN", "notes")).toBe(true);
  });

  it("accepts a .md file served with a text-ish mime (the preview route relabels markdown)", () => {
    // The server serves markdown as `text/plain` to defeat md→HTML sniffing, so
    // on that path the rich-render decision has to come from the name.
    expect(isMarkdownFile("text/plain", "report.md")).toBe(true);
    expect(isMarkdownFile("text/plain", "REPORT.MD")).toBe(true);
  });

  it("rejects a .md name under a non-text mime", () => {
    // A binary body named `.md` must not be routed through the HTML renderer.
    expect(isMarkdownFile("application/octet-stream", "report.md")).toBe(false);
  });

  it("rejects plain text and other file kinds", () => {
    expect(isMarkdownFile("text/plain", "notes.txt")).toBe(false);
    expect(isMarkdownFile("text/html", "page.html")).toBe(false);
    expect(isMarkdownFile("application/pdf", "file.pdf")).toBe(false);
    expect(isMarkdownFile("image/png", "shot.png")).toBe(false);
  });
});

/**
 * The derived presentation rule (#1177): the run page features a run's single
 * produced file, and features nothing at all otherwise.
 */
describe("featuredRunFile", () => {
  const produced = (id: string) => ({ ...file({ purpose: "agent_output", runId: RUN }), id });
  const uploaded = (id: string) => ({ ...file({ purpose: "user_upload", runId: RUN }), id });
  const chained = (id: string) => ({ ...file({ purpose: "agent_output", runId: EARLIER }), id });

  it("features nothing when the run produced no file", () => {
    expect(featuredRunFile([], RUN)).toBeUndefined();
    expect(featuredRunFile([uploaded("file_in_1"), uploaded("file_in_2")], RUN)).toBeUndefined();
  });

  it("features the single produced file", () => {
    expect(featuredRunFile([produced("file_out")], RUN)?.id).toBe("file_out");
  });

  it("features nothing when the run produced several files — they are just listed", () => {
    const three = [produced("file_1"), produced("file_2"), produced("file_3")];
    expect(featuredRunFile(three, RUN)).toBeUndefined();
  });

  it("never counts the files the run consumed as input", () => {
    // Two inputs + one output is still a single-file run, and one output among
    // several inputs stays the featured one.
    const mixed = [uploaded("file_in_1"), produced("file_out"), uploaded("file_in_2")];
    expect(featuredRunFile(mixed, RUN)?.id).toBe("file_out");
    // Conversely, inputs never make up the "exactly one" count on their own.
    expect(featuredRunFile([uploaded("file_in_1")], RUN)).toBeUndefined();
  });

  it("never counts a chained-in file another run produced", () => {
    // `GET /api/files?runId=X` answers the run's whole CONTAINER: it ORs
    // `files.run_id = X` with the ids extracted from `runs.input`. A file
    // chained in with `appfile://` is an INPUT of this run while still
    // carrying `purpose: "agent_output"` — it was produced by the earlier run
    // whose id it keeps. Matching on purpose alone featured (and previewed)
    // a file this run never produced.
    expect(featuredRunFile([chained("file_from_run_0")], RUN)).toBeUndefined();
    // And the mixed case: one consumed + one produced is a single-file run,
    // not the two-file "list them, feature nothing" case.
    expect(featuredRunFile([chained("file_from_run_0"), produced("file_out")], RUN)?.id).toBe(
      "file_out",
    );
  });
});

/**
 * Direction relative to the run being VIEWED — the rule the tile badge and the
 * Fichiers-tab filter both read. Each row carries two independent facts
 * (`purpose` = who made it, `runId` = which run it hangs off), and reading
 * either one alone mislabels a real, routine row.
 */
describe("runFileDirection", () => {
  it("calls a file this run produced an output", () => {
    expect(runFileDirection(file({ purpose: "agent_output", runId: RUN }), RUN)).toBe("output");
  });

  it("calls an upload made FOR this run an input, not an output", () => {
    // The bug this rule replaces: an input uploaded for a run is committed with
    // `purpose: "user_upload"` AND that run's id (apps/api/src/services/files.ts),
    // so a badge keyed on `runId === runId` alone announced the run's own
    // INPUT as something it had produced.
    expect(runFileDirection(file({ purpose: "user_upload", runId: RUN }), RUN)).toBe("input");
  });

  it("calls a file an EARLIER run produced an input of this one", () => {
    // The mirror bug: `GET /api/files?runId=X` answers the whole container, so
    // a file chained in with `appfile://` is listed here still carrying the
    // producing run's `purpose: "agent_output"`. Keyed on `purpose` alone, the
    // filter listed it as produced by a run that never touched it.
    expect(runFileDirection(file({ purpose: "agent_output", runId: EARLIER }), RUN)).toBe("input");
  });

  it("calls an unanchored upload an input", () => {
    expect(runFileDirection(file({ purpose: "user_upload", runId: null }), RUN)).toBe("input");
  });

  it("is the rule `producedRunFiles` selects on, so list and badge cannot drift", () => {
    const rows = [
      { ...file({ purpose: "user_upload", runId: RUN }), id: "file_in" },
      { ...file({ purpose: "agent_output", runId: EARLIER }), id: "file_chained" },
      { ...file({ purpose: "agent_output", runId: RUN }), id: "file_out" },
    ];
    expect(producedRunFiles(rows, RUN).map((f) => f.id)).toEqual(["file_out"]);
    expect(rows.filter((f) => runFileDirection(f, RUN) === "output").map((f) => f.id)).toEqual(
      producedRunFiles(rows, RUN).map((f) => f.id),
    );
    expect(rows.filter((f) => runFileDirection(f, RUN) === "input").map((f) => f.id)).toEqual([
      "file_in",
      "file_chained",
    ]);
  });
});

/**
 * What the Outcome pane lists. The Fichiers tab shows imported AND produced
 * files; Outcome shows only what the run PRODUCED, and this is the single
 * place that distinction is made.
 */
describe("producedRunFiles", () => {
  const produced = (id: string) => ({ ...file({ purpose: "agent_output", runId: RUN }), id });
  const uploaded = (id: string) => ({ ...file({ purpose: "user_upload", runId: RUN }), id });
  const chained = (id: string) => ({ ...file({ purpose: "agent_output", runId: EARLIER }), id });

  it("keeps the produced files, in order, and drops every upload", () => {
    const mixed = [
      uploaded("file_in_1"),
      produced("file_1"),
      uploaded("file_in_2"),
      produced("file_2"),
    ];
    expect(producedRunFiles(mixed, RUN).map((f) => f.id)).toEqual(["file_1", "file_2"]);
  });

  it("returns nothing for a run whose only files were uploads", () => {
    expect(producedRunFiles([uploaded("file_in_1"), uploaded("file_in_2")], RUN)).toEqual([]);
    expect(producedRunFiles([], RUN)).toEqual([]);
  });

  it("drops an `agent_output` file another run produced and this one consumed", () => {
    // Same container trap as above: `purpose` says who made it, `runId` says
    // which run. Outcome answers "what did THIS run produce".
    const mixed = [chained("file_from_run_0"), produced("file_1")];
    expect(producedRunFiles(mixed, RUN).map((f) => f.id)).toEqual(["file_1"]);
    expect(producedRunFiles([chained("file_from_run_0")], RUN)).toEqual([]);
  });

  it("is what the featured rule counts, so the two cannot disagree", () => {
    const one = [uploaded("file_in_1"), chained("file_from_run_0"), produced("file_out")];
    expect(producedRunFiles(one, RUN)).toHaveLength(1);
    expect(featuredRunFile(one, RUN)?.id).toBe("file_out");
  });
});

/**
 * The run page uses this tag to decide when a LIVE log frame should invalidate
 * its file caches. It is not where the file list comes from: that is
 * `producedRunFiles` over `GET /api/files`, i.e. the `files` table. The chat's
 * run line unions the same authoritative read over its log-derived chips
 * (`thread-run-line.tsx`), so neither reader can lose a file by
 * declining a tag.
 *
 * That is what makes the strict match affordable. Releases through
 * `v1.0.0-beta.51` wrote `event='document'` and `scripts/migration/0001`
 * deliberately left those rows alone ("run_logs keeps its `document://doc_…`
 * prose — immutable emitted text"), so the retired tag IS still on disk. It is
 * declined rather than aliased, and it costs nothing: the row it names is a
 * replay nudge whose file the `files` table already carries.
 */
describe("isPublishedFileLogEvent", () => {
  it("accepts the current tag", () => {
    expect(isPublishedFileLogEvent("file")).toBe(true);
  });

  it("rejects the retired pre-#1177 `document` tag", () => {
    // Accepted until the rename finished. Such rows DO exist on any database
    // upgraded from <= beta.51 (see the block comment above); declining them
    // costs a replay nudge, never a file.
    expect(isPublishedFileLogEvent("document")).toBe(false);
  });

  it("rejects every other run-log event, and the empty cases", () => {
    for (const other of ["log", "progress", "output", "input", "run_completed", "report", ""]) {
      expect(isPublishedFileLogEvent(other)).toBe(false);
    }
    expect(isPublishedFileLogEvent(null)).toBe(false);
    expect(isPublishedFileLogEvent(undefined)).toBe(false);
  });
});

describe("pinPreviewUrl", () => {
  it("keeps the first URL of a file when a refetch mints another token", () => {
    const first = pinPreviewUrl({ fileId: "file_1", url: undefined }, "file_1", "/p?t=a");
    expect(first).toEqual({ fileId: "file_1", url: "/p?t=a" });
    expect(pinPreviewUrl(first, "file_1", "/p?t=b")).toBe(first);
    expect(pinPreviewUrl(first, "file_1", null)).toBe(first);
  });

  it("starts over for another file", () => {
    const first = { fileId: "file_1", url: "/p/1?t=a" };
    expect(pinPreviewUrl(first, "file_2", "/p/2?t=b")).toEqual({
      fileId: "file_2",
      url: "/p/2?t=b",
    });
  });

  it("stays put while no URL has arrived, so a render never loops on it", () => {
    const empty = { fileId: "file_1", url: undefined };
    expect(pinPreviewUrl(empty, "file_1", undefined)).toBe(empty);
    expect(pinPreviewUrl(empty, "file_1", null)).toBe(empty);
  });
});

describe("mimeKind", () => {
  it("reads HTML as html, not text", () => {
    expect(mimeKind("text/html; charset=utf-8")).toBe("html");
    expect(mimeKind("application/xhtml+xml")).toBe("html");
    expect(mimeKind("text/plain")).toBe("text");
  });
});

describe("localViewableFile", () => {
  // `File` is lucide's icon in this file.
  const picked = (name: string, type: string) => new globalThis.File(["abc"], name, { type });

  it("shows an image or a text file from its object URL", () => {
    expect(localViewableFile(picked("a.png", "image/png"), "blob:a")).toEqual({
      id: "blob:a",
      name: "a.png",
      mime: "image/png",
      size: 3,
      preview_url: "blob:a",
      preview_kind: "image",
      local: true,
    });
    expect(localViewableFile(picked("n.md", "text/markdown"), "blob:n").preview_kind).toBe("text");
    expect(localViewableFile(picked("d.json", "application/json"), "blob:d").preview_kind).toBe(
      "text",
    );
    expect(localViewableFile(picked("p.pdf", "application/pdf"), "blob:p")).toMatchObject({
      preview_kind: "pdf",
      preview_url: "blob:p",
    });
  });

  it("previews neither html nor office files, and hands the viewer no URL for them", () => {
    for (const [name, type] of [
      ["p.html", "text/html"],
      ["d.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
      ["x", ""],
    ] as const) {
      expect(localViewableFile(picked(name, type), "blob:x")).toMatchObject({
        preview_kind: null,
        preview_url: null,
      });
    }
  });
});
