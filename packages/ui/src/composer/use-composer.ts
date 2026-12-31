// SPDX-License-Identifier: Apache-2.0

/** What a message being written may do: what its files wait for, what it lacks, when it leaves. */

import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { FileFieldLimits } from "@appstrate/core/form";
import type { TranscriptText } from "../transcript/transcript-text.ts";
import { isWritten, type Draft, type Drafts, type PlaceId, type StoredFile } from "./drafts.ts";
import { judgeFiles, placeFor, type FileMark, type FilePlace, type JudgedFile } from "./files.ts";

export interface ComposerGiven extends Pick<TranscriptText, "t" | "locale"> {
  drafts: Drafts;
  draftKey: string;
  /**
   * Whom it is for, an opaque id: a press held for one never leaves for another, and the files of
   * its fields never fill another's.
   */
  recipient: string;
  /**
   * Its version that is read, an opaque id: a press held for one never leaves for another, and the
   * files stay in its fields. Absent where there is none.
   */
  version?: string;
  /** What it would follow now, an opaque id; `null` before anything, absent where nothing is followed. */
  after?: string | null;
  /**
   * The message when it takes attachments, and each file field; none: it takes no file. Absent while
   * that is not read: nothing leaves, and no file is refused.
   */
  places?: readonly FilePlace[];
  /** Where its files go up, or why nowhere. */
  space: { id: string; name: string } | { unavailable: string };
  /** What is enough to leave: a word or any file, a word or an attachment, or nothing. */
  needs?: "something" | "message" | "nothing";
  /** Why nothing leaves now, unsaid when `true`: what is written stays, and can be emptied. */
  blocked?: ReactNode;
  parameters?: {
    missing: readonly string[];
    /** One was set: a message is prepared, though nothing is written. */
    changed?: boolean;
    /** Validates them, and shows the one at fault. */
    check: () => boolean;
  };
  sending?: boolean;
  /** `fields`: the addresses each file field holds. The values of the parameters are the surface's. */
  send: (
    message: { text: string; files: StoredFile[] },
    fields: Readonly<Record<string, string[]>>,
  ) => void;
}

export interface Composer extends Pick<ComposerGiven, "space" | "t" | "locale"> {
  places: readonly FilePlace[];
  text: string;
  write: (text: string) => void;
  /** The text now, which an editor may have written since the last render. */
  read: () => string;
  files: readonly JudgedFile[];
  /** Puts files in a place, or where they go by themselves; `null` while it takes none. */
  attach: ((files: readonly File[], place?: PlaceId) => void) | null;
  /** Opens the file picker; `null` while it takes none, or has no space to upload in. */
  pick: ((place?: PlaceId) => void) | null;
  place: (fileId: string, place: PlaceId) => void;
  /** The menu of places, which opens by itself on files that could go to several. */
  menuOpen: boolean;
  setMenuOpen: (open: boolean) => void;
  remove: (fileId: string) => void;
  /** Uploads in this space the files that are not there. */
  addHere: () => void;
  submit: () => void;
  /** A press sends, at once or as soon as its files are uploaded. */
  sendable: boolean;
  sending: boolean;
  /** Pressed while a file goes up: it leaves by itself. */
  waiting: boolean;
  /** Either: what is written stands as it is. */
  leaving: boolean;
  /** Written after something else than what it would follow. */
  moved: boolean;
  /** What keeps it, in one sentence. */
  says: ReactNode;
}

/** Nothing here changes them: they are not uploaded for nothing. */
const REFUSED: ReadonlySet<FileMark["kind"]> = new Set(["type", "size", "untaken"]);

const spaceOf = ({ space }: Pick<ComposerGiven, "space">) => ("id" in space ? space.id : undefined);

function weigh(given: ComposerGiven, draft: Draft) {
  const { recipient, places, needs = "something", parameters, blocked, sending, t } = given;
  const files = judgeFiles(draft.files, places, { recipient, spaceId: spaceOf(given) });
  const marks = files.flatMap(({ mark }) => mark ?? []);
  const writes =
    needs === "nothing" ||
    draft.text.trim() !== "" ||
    files.some(({ to }) => needs === "something" || to === null);
  const missing = [
    // Not named while nothing is prepared.
    ...(!writes && (files.length > 0 || parameters?.changed) ? [t("composer.message")] : []),
    ...(parameters?.missing ?? []),
    ...(places ?? []).flatMap((place) =>
      place.id !== null && place.required && !files.some(({ to }) => to === place.id)
        ? [place.label]
        : [],
    ),
  ];
  const sendable =
    places !== undefined &&
    !sending &&
    !blocked &&
    writes &&
    missing.length === 0 &&
    marks.every(({ kind }) => kind === "uploading");
  return { files, marks, missing, sendable };
}

/** All a press answers for: another word, file, recipient, version, space or run is another press. */
const pressOf = (given: ComposerGiven, { text, files }: Draft) =>
  JSON.stringify([
    given.draftKey,
    given.recipient,
    given.version,
    given.after,
    spaceOf(given),
    files.map(({ id, place }) => [id, place]),
    text,
  ]);

function askedOf(marks: readonly FileMark[], { space, t }: ComposerGiven): string | undefined {
  const count = (...kinds: FileMark["kind"][]) =>
    marks.filter(({ kind }) => kinds.includes(kind)).length;
  const refused = count("type", "size", "count", "untaken");
  if (refused > 0) return t("composer.files.remove", { count: refused });
  const unplaced = count("unplaced");
  if (unplaced > 0) return t("composer.files.place", { count: unplaced });
  const elsewhere = count("elsewhere");
  if (elsewhere > 0)
    return "id" in space
      ? t("composer.files.add", { count: elsewhere, space: space.name })
      : space.unavailable;
  const failed = count("failed");
  return failed > 0 ? t("composer.files.retry", { count: failed }) : undefined;
}

/** Hung from the page: a phone's menu, whose row opened it, is gone once it answers. */
function openPicker({ accept, multiple }: FileFieldLimits, take: (files: File[]) => void) {
  const input = document.createElement("input");
  input.type = "file";
  input.hidden = true;
  input.multiple = !!multiple;
  if (accept) input.accept = accept;
  input.onchange = () => {
    input.remove();
    take(Array.from(input.files ?? []));
  };
  input.oncancel = () => input.remove();
  document.body.appendChild(input);
  input.click();
}

export function useComposer(given: ComposerGiven): Composer {
  const { drafts, draftKey, recipient, after = null, places = [], space, t, locale } = given;
  const spaceId = spaceOf(given);
  const now = () => drafts.get(draftKey);
  const draft = useSyncExternalStore(drafts.subscribe, now, now);
  const { files, marks, missing, sendable } = weigh(given, draft);

  /** Sends what is written now, unless something keeps it; answers whether its uploads alone do. */
  const leave = (): boolean => {
    const { text } = now();
    const ready = weigh(given, now());
    if (!ready.sendable || !(given.parameters?.check() ?? true)) return false;
    if (ready.marks.length > 0) return true;
    const sent = ready.files.filter((file) => file.mark === null);
    const fields: Record<string, string[]> = {};
    for (const { to, uri } of sent) if (typeof to === "string") (fields[to] ??= []).push(uri);
    const attached = sent.filter(({ to }) => to === null);
    given.send(
      {
        text,
        files: attached.map(({ uri, source: { name, type, size } }) => ({ uri, name, type, size })),
      },
      fields,
    );
    return false;
  };

  const [held, setHeld] = useState<{ press: string } | null>(null);
  const holds = held !== null && sendable && held.press === pressOf(given, draft);
  // For good: the message may come back to what was pressed, not the press.
  if (held !== null && !holds) setHeld(null);
  const waiting = holds && marks.length > 0;
  const due = holds && marks.length === 0;
  const left = useRef(held);
  const release = useEffectEvent(() => {
    // Once: React may run an effect again.
    if (left.current === held) return;
    left.current = held;
    leave();
  });
  useEffect(() => {
    if (due) release();
  }, [due]);

  const [menuOpen, setMenuOpen] = useState(false);
  /** Uploads here those of `ids` that something takes, all by default. */
  const bring = (ids?: readonly string[]) => {
    if (spaceId === undefined) return;
    const taken = weigh(given, now()).files.filter(({ mark }) => !mark || !REFUSED.has(mark.kind));
    drafts.addTo(
      draftKey,
      spaceId,
      taken.map(({ id }) => id).filter((id) => ids?.includes(id) ?? true),
    );
  };
  const own = places.find(({ id }) => id === null) ?? (places.length === 1 ? places[0] : undefined);
  const leaving = !!given.sending || waiting;
  const takesFiles = places.length > 0 && !leaving;
  const attach = (chosen: readonly File[], id = own?.id) => {
    const place = id === undefined ? undefined : placeFor(recipient, id);
    const added = chosen.map((file) => drafts.add(draftKey, file, { place, after }));
    const asked = weigh(given, now()).marks.some(({ kind }) => kind === "unplaced");
    bring(added);
    if (place === undefined && asked) setMenuOpen(true);
  };

  return {
    places,
    space,
    t,
    locale,
    text: draft.text,
    write: (text) => drafts.write(draftKey, text, after),
    read: () => now().text,
    files,
    attach: takesFiles ? attach : null,
    pick:
      takesFiles && spaceId !== undefined
        ? (id) => {
            const place = places.find((each) => each.id === id) ?? own;
            openPicker(place?.limits ?? { multiple: true }, (chosen) => attach(chosen, place?.id));
          }
        : null,
    place: (fileId, id) => drafts.place(draftKey, fileId, placeFor(recipient, id)),
    menuOpen,
    setMenuOpen,
    remove: (fileId) => drafts.remove(draftKey, fileId),
    addHere: () => bring(),
    submit: () => {
      if (leave()) setHeld({ press: pressOf(given, now()) });
    },
    sendable,
    sending: !!given.sending,
    waiting,
    leaving,
    moved: given.after !== undefined && isWritten(draft) && draft.after !== given.after,
    says:
      (given.blocked !== true && given.blocked) ||
      askedOf(marks, given) ||
      (waiting && t("composer.files.wait", { count: marks.length })) ||
      (missing.length > 0 && t("composer.missing", { fields: missing.join(", ") })) ||
      null,
  };
}
