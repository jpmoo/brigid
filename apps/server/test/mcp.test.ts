import assert from "node:assert/strict";
import { acceptedDoc, baseDoc, countWords, proseToText, resolveSuggestion, suggestionsIn } from "@brigid/shared";
import type { ProseDoc, ProseText } from "@brigid/shared";
import { extractText } from "../src/blocks/text.js";
import {
  EditRefused,
  applyEdits,
  proseFromText,
  renderProse,
  trimCommon,
} from "../src/mcp/prose-ops.js";
import type { Mode } from "../src/mcp/prose-ops.js";
import { holdEditing, isBeingEdited, releaseEditing } from "../src/blocks/editing.js";

let passed = 0;
const check = (name: string, run: () => void) => {
  try {
    run();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    console.log(`  FAIL ${name}`);
    console.log(`       ${(err as Error).message.split("\n")[0]}`);
    process.exitCode = 1;
  }
};

const text = (t: string, ...types: ("em" | "strong")[]): ProseText =>
  types.length ? { type: "text", text: t, marks: types.map((type) => ({ type })) } : { type: "text", text: t };
const doc = (...paragraphs: ProseText[][]): ProseDoc => ({
  type: "doc",
  content: paragraphs.map((content) => ({ type: "paragraph", content })),
});

const edit: Mode = { kind: "edit" };
let n = 0;
const suggest = (): Mode => ({ kind: "suggest", at: "2026-12-18T12:00:00Z", id: () => `s${(n += 1)}` });

const sample = doc(
  [text("The captain read "), text("The Odyssey", "em"), text(" by lamplight.")],
  [text("He did not sleep. He thought about the sea.")],
);

console.log("edits");

check("a replacement keeps the emphasis of what it replaces", () => {
  const { doc: out } = applyEdits(sample, [{ find: "The Odyssey", replace: "The Iliad" }], edit);
  assert.equal(renderProse(out, false).split("\n\n")[0], "The captain read *The Iliad* by lamplight.");
});

check("straight quotes find curly ones", () => {
  const curly = doc([text("“Listen,” she said. It’s late.")]);
  const { doc: out } = applyEdits(curly, [{ find: "It's late.", replace: "It is late." }], edit);
  assert.equal(proseToText(out), "“Listen,” she said. It is late.");
});

check("a passage can run across a paragraph break, and merge the two", () => {
  const { doc: out } = applyEdits(sample, [{ find: "lamplight.\n\nHe did", replace: "lamplight, and did" }], edit);
  assert.equal(out.content.length, 1);
  assert.match(proseToText(out), /by lamplight, and did not sleep/);
});

check("a blank line in a replacement opens a paragraph", () => {
  const { doc: out } = applyEdits(sample, [{ find: "sleep. He", replace: "sleep.\n\nHe" }], edit);
  assert.equal(out.content.length, 3);
  assert.equal(proseToText(out).split("\n\n")[2], "He thought about the sea.");
});

check("a passage that appears twice is refused without an occurrence", () => {
  assert.throws(() => applyEdits(sample, [{ find: "He", replace: "She" }], edit), EditRefused);
});

check("occurrence picks one, all takes every one", () => {
  const one = applyEdits(sample, [{ find: "He ", replace: "She ", occurrence: 2 }], edit).doc;
  assert.equal(proseToText(one).split("\n\n")[1], "He did not sleep. She thought about the sea.");
  const every = applyEdits(sample, [{ find: "He ", replace: "She ", all: true }], edit);
  assert.deepEqual(every.changed, [2]);
});

check("a passage that is not there is refused, and nothing changes", () => {
  assert.throws(
    () => applyEdits(sample, [{ find: "captain", replace: "commander" }, { find: "whale", replace: "x" }], edit),
    EditRefused,
  );
});

check("emphasis markers in what was read can't be quoted back by mistake", () => {
  assert.throws(() => applyEdits(sample, [{ find: "*The Odyssey*", replace: "x" }], edit), EditRefused);
});

console.log("suggestions");

check("only the words that differ are marked", () => {
  const { doc: out } = applyEdits(sample, [{ find: "He thought about the sea.", replace: "He dreamed about the sea." }], suggest());
  const [one] = suggestionsIn(out);
  assert.equal(suggestionsIn(out).length, 1);
  assert.equal(one!.kind, "replace");
  assert.equal(one!.removed, "thought");
  assert.equal(one!.added, "dreamed");
});

check("a misspelling is replaced as a whole word, not two letters", () => {
  const typo = doc([text("They would recieve the news.")]);
  const [one] = suggestionsIn(applyEdits(typo, [{ find: "recieve", replace: "receive" }], suggest()).doc);
  assert.equal(one!.removed, "recieve");
  assert.equal(one!.added, "receive");
});

check("an insertion is an addition, with nothing struck", () => {
  const { doc: out } = applyEdits(sample, [{ find: "did not sleep.", replace: "did not sleep at all." }], suggest());
  const [one] = suggestionsIn(out);
  assert.equal(one!.kind, "add");
  assert.equal(one!.added, " at all");
});

check("nothing counts until accepted", () => {
  const { doc: out } = applyEdits(sample, [{ find: "by lamplight.", replace: "by the light of a single lamp." }], suggest());
  assert.equal(countWords(extractText(out)), countWords(extractText(sample)));
  assert.equal(proseToText(baseDoc(out)), proseToText(sample));
  assert.match(proseToText(acceptedDoc(out)), /by the light of a single lamp\./);
});

check("accepting gives exactly the text asked for; rejecting gives the original back", () => {
  const { doc: out } = applyEdits(sample, [{ find: "He did not sleep.", replace: "He could not sleep." }], suggest());
  const id = suggestionsIn(out)[0]!.id;
  assert.equal(proseToText(resolveSuggestion(out, id, true)).split("\n\n")[1], "He could not sleep. He thought about the sea.");
  assert.equal(proseToText(resolveSuggestion(out, id, false)), proseToText(sample));
});

check("a suggested paragraph break is a break suggestion", () => {
  const { doc: out } = applyEdits(sample, [{ find: "sleep. He", replace: "sleep.\n\nHe" }], suggest());
  assert.equal(proseToText(baseDoc(out)), proseToText(sample));
  assert.equal(acceptedDoc(out).content.length, 3);
});

check("a change touching a pending suggestion is refused", () => {
  const { doc: once } = applyEdits(sample, [{ find: "thought", replace: "dreamed" }], suggest());
  assert.throws(() => applyEdits(once, [{ find: "thought about", replace: "wondered about" }], suggest()), EditRefused);
  assert.throws(() => applyEdits(once, [{ find: "thought about", replace: "wondered about" }], edit), EditRefused);
  // Elsewhere in the same section is fine.
  assert.doesNotThrow(() => applyEdits(once, [{ find: "captain", replace: "commander" }], suggest()));
});

check("suggested words are not there to be quoted yet", () => {
  const { doc: once } = applyEdits(sample, [{ find: "the sea.", replace: "the grey sea." }], suggest());
  assert.throws(() => applyEdits(once, [{ find: "grey sea", replace: "dark sea" }], edit), EditRefused);
});

console.log("reading and writing");

check("pending changes read inline in CriticMarkup", () => {
  const { doc: out } = applyEdits(sample, [{ find: "thought", replace: "dreamed" }], suggest());
  assert.match(renderProse(out, true), /\{--thought--\}\{\+\+dreamed\+\+\}/);
  assert.doesNotMatch(renderProse(out, false), /dreamed/);
});

check("new prose takes emphasis from Markdown, and a stray asterisk stays one", () => {
  const made = proseFromText("She read *Ulysses* twice.\n\nIt was **long**. 5 * 3 is fifteen.");
  assert.equal(made.content.length, 2);
  assert.equal(renderProse(made, false), "She read *Ulysses* twice.\n\nIt was **long**. 5 * 3 is fifteen.");
});

check("trimming stops at word edges", () => {
  assert.deepEqual(trimCommon([..."the old grey dog"], [..."the old brown dog"]), { prefix: 8, suffix: 4 });
});

check("a batch that opens with a new paragraph keeps every later suggestion, curly quotes and all", () => {
  // The shape of a real section: an empty first paragraph, then prose with
  // typeset quotes, and a batch whose first change adds a paragraph at the top.
  const section: ProseDoc = {
    type: "doc",
    content: [
      { type: "paragraph" },
      { type: "paragraph", content: [text("Every voice has a history. It’s older than we think.")] },
      { type: "paragraph", content: [text("She said, “Hurt people hurt people.” Then she left.")] },
      { type: "paragraph", content: [text("After all, what doesn’t kill you makes you stronger.")] },
    ],
  } as ProseDoc;
  const { doc: out } = applyEdits(
    section,
    [
      { find: "Every voice", replace: "A new opening line.\n\nEvery voice" },
      { find: "It's older", replace: "It is older" },
      { find: "\"Hurt people hurt people.”", replace: "“Hurt people hurt others.”" },
      { find: "Then she left.", replace: "Then she left the room." },
      { find: "After all, what doesn’t", replace: "We say that what doesn’t" },
      { find: "makes you stronger", replace: "makes you stronger, though it rarely does" },
    ],
    suggest(),
  );
  assert.equal(suggestionsIn(out).length, 6);
  assert.equal(extractText(out), extractText(section));
  const rendered = renderProse(out, true);
  for (const piece of ["A new opening line.", "It is", "others", "the room", "We say that", "rarely does"]) {
    assert.ok(rendered.includes(piece), piece);
  }
  assert.deepEqual(acceptedDoc(out).content.length, 5);
});

check("a section open in the editor is claimed until it is let go, or the claim lapses", () => {
  const block = "00000000-0000-4000-8000-000000000001";
  assert.equal(isBeingEdited(block), false);
  assert.equal(holdEditing(block, "tab-one-holder"), false);
  assert.equal(isBeingEdited(block), true);
  assert.equal(holdEditing(block, "tab-one-holder"), true);
  holdEditing(block, "tab-two-holder");
  releaseEditing(block, "tab-one-holder");
  assert.equal(isBeingEdited(block), true, "another tab still holds it");
  releaseEditing(block, "tab-two-holder");
  assert.equal(isBeingEdited(block), false);
});

console.log(`\n${passed} passed`);
