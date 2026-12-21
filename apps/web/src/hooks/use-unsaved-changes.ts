// SPDX-License-Identifier: Apache-2.0

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPath, useBlocker, useLocation, type BlockerFunction } from "react-router";
import { leavesEditor, type EditorPlace } from "../lib/editor-place";

export interface UnsavedBlocker {
  state: "blocked" | "unblocked";
  /** Other forms are dirty too: leaving discards them all, so "save and leave" is not offered. */
  othersDirty: boolean;
  /** Leaves without saving: every draft asked about is dropped. */
  discard: () => void;
  /** Leaves once the draft is saved. */
  proceed: () => void;
  reset: () => void;
}

export const EditorPlaceContext = createContext<EditorPlace>(() => "");

interface Guard {
  id: symbol;
  /** The location the form renders at. */
  path: string;
  place: EditorPlace;
  dirty: boolean;
  /** The user agreed to leave: the draft no longer blocks, until its form is clean again. */
  skip: boolean;
  /** Drops the draft: a form can outlive the leave, when only the space or the persona changes. */
  discard: () => void;
}

/** A leave decision waiting on the user, shown by the form of the first draft it names. */
interface Ask {
  guards: Guard[];
  leave: () => void;
  reset: () => void;
}

const guards = new Map<symbol, Guard>();
const dirtyGuards = () => [...guards.values()].filter((guard) => guard.dirty && !guard.skip);

let ask: Ask | null = null;
const listeners = new Set<() => void>();
function setAsk(next: Ask | null) {
  ask = next;
  for (const listener of listeners) listener();
}
const subscribeAsk = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const getAsk = () => ask;

/** The drafts a blocked navigation leaves, read when the router asks. */
let leaving: Guard[] = [];

const shouldBlock: BlockerFunction = ({ nextLocation }) => {
  const to = new URL(createPath(nextLocation), window.location.origin);
  leaving = dirtyGuards().filter((g) => leavesEditor(new URL(g.path, to), to, g.place));
  return leaving.length > 0;
};

/**
 * The app's one router blocker (React Router allows one): a navigation that unmounts a
 * dirty form asks once for every dirty form. Mount once, inside the data router.
 */
export function UnsavedChangesGuard() {
  const blocker = useBlocker(shouldBlock);
  useEffect(() => {
    if (blocker.state !== "blocked" || leaving.length === 0) return;
    const mine: Ask = { guards: leaving, leave: blocker.proceed, reset: blocker.reset };
    setAsk(mine);
    return () => {
      if (ask === mine) setAsk(null);
    };
  }, [blocker]);
  useEffect(() => {
    const unload = (event: BeforeUnloadEvent) => {
      if (dirtyGuards().length === 0) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", unload);
    return () => window.removeEventListener("beforeunload", unload);
  }, []);
  return null;
}

/**
 * A change of persona (entering or leaving « Voir en tant que », and changing organization, which
 * leaves it) is a store write: it redraws every form with no navigation for the router's blocker
 * to stop, so it asks here first, for every dirty form. A plain navigation needs none of this.
 */
export function requestPersonaChange(action: () => void): void {
  const guards = dirtyGuards();
  if (guards.length === 0) {
    action();
    return;
  }
  setAsk({
    guards,
    leave: () => {
      setAsk(null);
      action();
    },
    reset: () => setAsk(null),
  });
}

/** `skip` covers the navigations the leave starts before the forms re-render clean. */
function proceed({ guards, leave }: Ask) {
  for (const guard of guards) guard.skip = true;
  leave();
}

const noop = () => {};
const UNBLOCKED: UnsavedBlocker = {
  state: "unblocked",
  othersDirty: false,
  discard: noop,
  proceed: noop,
  reset: noop,
};

export function useUnsavedChanges(
  isDirty: boolean,
  discard: () => void,
): { blocker: UnsavedBlocker } {
  const location = useLocation();
  const place = useContext(EditorPlaceContext);
  const [id] = useState(() => Symbol());
  const guard = useRef<Guard>({ id, path: "", place, dirty: isDirty, skip: false, discard });
  const path = createPath(location);
  useLayoutEffect(() => {
    Object.assign(guard.current, { path, place, dirty: isDirty, discard });
    if (!isDirty) guard.current.skip = false;
  }, [path, place, isDirty, discard]);
  useLayoutEffect(() => {
    if (!isDirty) return;
    guards.set(id, guard.current);
    return () => {
      guards.delete(id);
    };
  }, [id, isDirty]);
  const asked = useSyncExternalStore(subscribeAsk, getAsk, getAsk);
  const mine = asked?.guards[0]?.id === id ? asked : null;
  if (!mine) return { blocker: UNBLOCKED };
  return {
    blocker: {
      state: "blocked",
      othersDirty: mine.guards.length > 1,
      discard: () => {
        for (const guard of mine.guards) guard.discard();
        proceed(mine);
      },
      proceed: () => proceed(mine),
      reset: mine.reset,
    },
  };
}
