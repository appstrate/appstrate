// SPDX-License-Identifier: Apache-2.0

/** The messages a page writes: what each holds, how long, and where its files are uploaded. */

import { describe, expect, it } from "bun:test";
import { createDrafts, type StoredFile } from "../src/composer/drafts.ts";

const pdf = (name: string) => new File(["x"], name, { type: "application/pdf" });
const STORED: StoredFile = {
  uri: "appstrate://files/file_1",
  name: "bilan.pdf",
  type: "application/pdf",
  size: 12,
};

/** A store whose uploads are answered by hand, by the name of their file. */
function page() {
  const under = new Map<string, PromiseWithResolvers<string> & { signal?: AbortSignal }>();
  const asked: string[] = [];
  let told = 0;
  const drafts = createDrafts({
    stage: (file, spaceId, signal) => {
      const answer = Promise.withResolvers<string>();
      signal?.addEventListener("abort", () => answer.reject(signal.reason));
      asked.push(`${file.name} in ${spaceId}`);
      under.set(`${file.name} in ${spaceId}`, { ...answer, signal });
      return answer.promise;
    },
  });
  drafts.subscribe(() => void told++);
  const settled = () => new Promise(setImmediate);
  return {
    drafts,
    asked,
    told: () => told,
    aborted: (upload: string) => under.get(upload)!.signal!.aborted,
    land: (upload: string) => {
      under.get(upload)!.resolve(`upload://${upload}`);
      return settled();
    },
    refuse: (upload: string, error: unknown) => {
      under.get(upload)!.reject(error);
      return settled();
    },
    settled,
    /** Puts `file` in the draft and uploads it in `a`, as the box does. */
    choose: (key: string, file: File, after: string | null = null) => {
      const id = drafts.add(key, file, { place: null, after });
      drafts.addTo(key, "a", [id]);
      return id;
    },
    names: (key: string) => drafts.get(key).files.map(({ source }) => source.name),
    /** Where the files of `key` stand, by space. */
    where: (key: string) => drafts.get(key).files.map((file) => file.in),
  };
}

describe("a draft", () => {
  it("is read as soon as it is written, and is the same object until it changes", () => {
    const { drafts, told } = page();
    drafts.write("one", "Bon", null);
    const held = drafts.get("one");
    expect(held.text).toBe("Bon");
    drafts.write("two", "Autre", null);
    drafts.write("one", "Bon", null);
    expect(drafts.get("one")).toBe(held);
    expect(told()).toBe(2);
    drafts.write("one", "Bonjour", null);
    expect(drafts.get("one")).not.toBe(held);
    expect(held.text).toBe("Bon");
  });

  it("is over once emptied of its text and of its files", () => {
    const { drafts, choose } = page();
    const none = drafts.get("one");
    expect(none).toEqual({ text: "", files: [], after: null });
    drafts.write("one", "Bonjour", "run_1");
    choose("one", pdf("a.pdf"), "run_1");
    drafts.write("one", "", "run_1");
    expect(drafts.get("one")).toMatchObject({ text: "", after: "run_1" });
    drafts.remove("one", drafts.get("one").files[0]!.id);
    expect(drafts.get("one")).toBe(none);
  });

  it("keeps the date of what it was written after, from its first word or its first file", () => {
    const { drafts, choose } = page();
    drafts.write("words", "Bon", "run_1");
    drafts.write("words", "Bonjour", "run_2");
    expect(drafts.get("words").after).toBe("run_1");
    choose("file", pdf("a.pdf"), "run_1");
    drafts.write("file", "Voici", "run_2");
    expect(drafts.get("file").after).toBe("run_1");
    // A blank is no message yet.
    drafts.write("blank", " ", "run_1");
    drafts.write("blank", " B", "run_2");
    expect(drafts.get("blank").after).toBe("run_2");
    drafts.follow("words", "run_3");
    expect(drafts.get("words").after).toBe("run_3");
    drafts.follow("none", "run_3");
    expect(drafts.get("none").after).toBeNull();
  });

  it("takes what is put in it below what is written", () => {
    const { drafts, asked } = page();
    drafts.put("one", { text: "Relis ceci", files: [STORED] });
    expect(drafts.get("one").text).toBe("Relis ceci");
    drafts.put("one", { text: "Et ceci" });
    drafts.put("one", { text: "", files: [STORED] });
    expect(drafts.get("one").text).toBe("Relis ceci\n\nEt ceci");
    expect(drafts.get("one").files.map(({ source, place }) => ({ source, place }))).toEqual([
      { source: STORED, place: null },
      { source: STORED, place: null },
    ]);
    expect(new Set(drafts.get("one").files.map(({ id }) => id)).size).toBe(2);
    // Stored already: it goes as it is.
    drafts.addTo(
      "one",
      "a",
      drafts.get("one").files.map(({ id }) => id),
    );
    expect(asked).toEqual([]);
  });

  it("tells no one once they left", () => {
    const { drafts } = page();
    let heard = 0;
    const leave = drafts.subscribe(() => void heard++);
    drafts.write("one", "B", null);
    leave();
    drafts.write("one", "Bo", null);
    expect(heard).toBe(1);
  });
});

describe("the files of a draft", () => {
  it("go up as they are added, each to its own answer", async () => {
    const { land, refuse, where, asked, choose } = page();
    choose("one", pdf("a.pdf"));
    choose("one", pdf("b.pdf"));
    choose("one", pdf("c.pdf"));
    expect(asked).toEqual(["a.pdf in a", "b.pdf in a", "c.pdf in a"]);
    expect(where("one")).toEqual([{ a: "going" }, { a: "going" }, { a: "going" }]);
    await land("b.pdf in a");
    await refuse(
      "a.pdf in a",
      Object.assign(new Error("full"), { code: "storage_limit_exceeded" }),
    );
    await refuse("c.pdf in a", new TypeError("Failed to fetch"));
    expect(where("one")).toEqual([
      { a: { refused: "storage_limit_exceeded" } },
      { a: { uri: "upload://b.pdf in a" } },
      { a: { refused: "failed" } },
    ]);
  });

  it("stay in the page until they are added to a space", () => {
    const { drafts, asked, where } = page();
    drafts.add("one", pdf("a.pdf"), { place: null, after: null });
    expect(where("one")).toEqual([{}]);
    expect(asked).toEqual([]);
  });

  it("enter another space when asked, once in each", async () => {
    const { drafts, asked, land, refuse, where, choose } = page();
    choose("one", pdf("a.pdf"));
    choose("one", pdf("b.pdf"));
    const ids = drafts.get("one").files.map(({ id }) => id);
    drafts.addTo("one", "b", [ids[0]!]);
    drafts.addTo("one", "b", ids);
    expect(asked).toEqual(["a.pdf in a", "b.pdf in a", "a.pdf in b", "b.pdf in b"]);
    await land("a.pdf in b");
    await land("a.pdf in a");
    await refuse("b.pdf in b", new Error("offline"));
    // The one that failed alone.
    drafts.addTo("one", "b", ids);
    expect(asked.slice(4)).toEqual(["b.pdf in b"]);
    expect(where("one")).toEqual([
      { a: { uri: "upload://a.pdf in a" }, b: { uri: "upload://a.pdf in b" } },
      { a: "going", b: "going" },
    ]);
  });

  it("are placed, and stop going up everywhere once removed", async () => {
    const { drafts, aborted, names, settled, told, choose } = page();
    const id = drafts.add("one", pdf("a.pdf"), { after: null });
    choose("one", pdf("b.pdf"));
    expect(drafts.get("one").files[0]!.place).toBeUndefined();
    drafts.place("one", id, "contrat");
    expect(drafts.get("one").files.map(({ place }) => place)).toEqual(["contrat", null]);
    drafts.addTo("one", "a", [id]);
    drafts.addTo("one", "b", [id]);
    drafts.remove("one", id);
    expect(names("one")).toEqual(["b.pdf"]);
    expect(["a.pdf in a", "a.pdf in b", "b.pdf in a"].map(aborted)).toEqual([true, true, false]);
    // What the stopped uploads answer changes nothing.
    const before = told();
    await settled();
    expect(told()).toBe(before);
  });
});

describe("a draft that moves", () => {
  it("goes below what is there, its uploads under way with it", async () => {
    const { drafts, land, names, where, choose } = page();
    drafts.write("new", "Compare", "run_1");
    choose("new", pdf("a.pdf"));
    drafts.write("chat_1", "Avant", "run_2");
    drafts.move("new", "chat_1");
    expect(drafts.get("new").text).toBe("");
    expect(drafts.get("chat_1")).toMatchObject({ text: "Avant\n\nCompare", after: "run_2" });
    await land("a.pdf in a");
    expect(names("chat_1")).toEqual(["a.pdf"]);
    expect(where("chat_1")).toEqual([{ a: { uri: "upload://a.pdf in a" } }]);
  });

  it("keeps its date where nothing is written, and itself where it already is", () => {
    const { drafts, told } = page();
    drafts.write("new", "Compare", "run_1");
    drafts.move("new", "chat_1");
    expect(drafts.get("chat_1")).toEqual({ text: "Compare", files: [], after: "run_1" });
    const before = told();
    drafts.move("chat_1", "chat_1");
    drafts.move("none", "chat_1");
    expect(drafts.get("chat_1").text).toBe("Compare");
    expect(told()).toBe(before);
  });
});

describe("the end of a draft", () => {
  it("stops its uploads, and leaves the others", async () => {
    const { drafts, aborted, names, choose } = page();
    choose("one", pdf("a.pdf"));
    choose("two", pdf("b.pdf"));
    drafts.end("one");
    expect([names("one"), names("two")]).toEqual([[], ["b.pdf"]]);
    expect(["a.pdf in a", "b.pdf in a"].map(aborted)).toEqual([true, false]);
  });

  it("comes to all with the organization", async () => {
    const { drafts, aborted, names, told, settled, choose } = page();
    drafts.write("one", "Bonjour", null);
    choose("two", pdf("b.pdf"));
    const before = told();
    drafts.clear();
    expect([drafts.get("one").text, names("two")]).toEqual(["", []]);
    expect(aborted("b.pdf in a")).toBe(true);
    await settled();
    expect(told()).toBe(before + 1);
  });
});
