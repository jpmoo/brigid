import { baseDoc, normalizeProse, suggestionsIn } from "@brigid/shared";
import type { ProseDoc, ProseMark, ProseParagraph, ProseText } from "@brigid/shared";

/**
 * Edits and suggestions made from a conversation, on a section's prose.
 *
 * The assistant sees a section as text and says what to change by quoting it:
 * "find this, put that in its place". The work here is carrying that back into
 * the document — paragraphs of runs, some of them italic, some of them already
 * proposed changes — without losing the emphasis around the change, and, for a
 * suggestion, marking it exactly as the editor would have, so it shows up in
 * Brigid with an accept and a reject like any other.
 *
 * The document is flattened to one line of characters for this, with a marker
 * wherever a paragraph ends. A quoted passage can then run across a paragraph
 * break, and a replacement can open one, using the same arithmetic as a change
 * inside a sentence.
 *
 * What is matched is the prose as it stands: words suggested and not accepted
 * are not there yet, struck words still are. And no change may touch a pending
 * suggestion. There is no right answer for an edit that lands half inside one,
 * so it is refused, and the writer can settle it first.
 */

/** A character, or the break before a paragraph — carrying that paragraph's own properties. */
type Cell =
  | { kind: "ch"; ch: string; marks: ProseMark[] }
  | { kind: "brk"; para: ParaProps };

type ParaProps = Pick<ProseParagraph, "blockquote" | "split" | "join">;

interface Flat {
  head: ParaProps;
  cells: Cell[];
}

const EMPHASIS = new Set(["strong", "em", "underline"]);
const SUGGESTION = new Set(["ins", "del", "fmt"]);

function propsOf(p: ProseParagraph): ParaProps {
  return {
    ...(p.blockquote ? { blockquote: true } : {}),
    ...(p.split ? { split: p.split } : {}),
    ...(p.join ? { join: p.join } : {}),
  };
}

function flatten(doc: ProseDoc): Flat {
  const cells: Cell[] = [];
  doc.content.forEach((p, i) => {
    if (i > 0) cells.push({ kind: "brk", para: propsOf(p) });
    for (const run of p.content ?? []) {
      for (const ch of run.text) cells.push({ kind: "ch", ch, marks: run.marks ?? [] });
    }
  });
  return { head: doc.content[0] ? propsOf(doc.content[0]) : {}, cells };
}

function rebuild(flat: Flat): ProseDoc {
  const paragraphs: ProseParagraph[] = [];
  let current: ProseParagraph = { type: "paragraph", ...flat.head, content: [] };
  for (const cell of flat.cells) {
    if (cell.kind === "brk") {
      paragraphs.push(current);
      current = { type: "paragraph", ...cell.para, content: [] };
      continue;
    }
    const run: ProseText = cell.marks.length
      ? { type: "text", text: cell.ch, marks: cell.marks }
      : { type: "text", text: cell.ch };
    current.content!.push(run);
  }
  paragraphs.push(current);
  return normalizeProse({ type: "doc", content: paragraphs });
}

/** Whether a cell is part of the prose as it stands. */
const inBase = (cell: Cell) =>
  cell.kind === "ch" ? !cell.marks.some((m) => m.type === "ins") : !cell.para.split;

/** Whether a cell belongs to a pending suggestion of any kind. */
const pending = (cell: Cell) =>
  cell.kind === "ch"
    ? cell.marks.some((m) => SUGGESTION.has(m.type))
    : Boolean(cell.para.split || cell.para.join);

/**
 * Quotes and spaces folded, so a passage quoted with straight quotes finds the
 * curly ones in the manuscript and the other way round. One character for one,
 * so positions carry straight across.
 */
function fold(ch: string): string {
  if (ch === "‘" || ch === "’" || ch === "ʼ") return "'";
  if (ch === "“" || ch === "”") return '"';
  if (ch === " ") return " ";
  return ch;
}

/** A paragraph break, however it was written: one newline or several. */
const BREAK = "\n";
export function normalizeBreaks(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[ \t]*\n(?:[ \t]*\n)*[ \t]*/g, BREAK);
}

/** One place a quoted passage was found, as cell indexes, end exclusive. */
interface Hit {
  start: number;
  end: number;
}

function findAll(flat: Flat, find: string): Hit[] {
  const visible: number[] = [];
  let text = "";
  flat.cells.forEach((cell, i) => {
    if (!inBase(cell)) return;
    visible.push(i);
    text += cell.kind === "brk" ? BREAK : fold(cell.ch);
  });
  // Code points, so a character outside the basic plane is still one position.
  const hay = [...text];
  const needle = [...normalizeBreaks(find)].map(fold);
  const hits: Hit[] = [];
  if (needle.length === 0) return hits;
  outer: for (let i = 0; i + needle.length <= hay.length; ) {
    for (let k = 0; k < needle.length; k += 1) {
      if (hay[i + k] !== needle[k]) {
        i += 1;
        continue outer;
      }
    }
    hits.push({ start: visible[i]!, end: visible[i + needle.length - 1]! + 1 });
    i += needle.length;
  }
  return hits;
}

const isWordChar = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}'’]/u.test(ch);
/** A position at the edge of a word: the start, the end, or beside a space or punctuation. */
const edge = (s: string[], p: number) =>
  p === 0 || p === s.length || !isWordChar(s[p - 1]) || !isWordChar(s[p]);

/**
 * How much of the start and end of a change is not really changing, in whole
 * words.
 *
 * Asked to replace "the old grey dog" with "the old brown dog", the change is
 * one word, and a suggestion that strikes and retypes all four would bury it.
 * So the common start and end are trimmed off — but only back to a word's edge,
 * because "recieve" becoming "receive" reads better as one word replaced than
 * as "ie" struck and "ei" typed in the middle of it.
 */
export function trimCommon(was: string[], now: string[]): { prefix: number; suffix: number } {
  let prefix = 0;
  while (prefix < was.length && prefix < now.length && was[prefix] === now[prefix]) prefix += 1;
  while (prefix > 0 && !(edge(was, prefix) && edge(now, prefix))) prefix -= 1;

  let suffix = 0;
  const room = Math.min(was.length, now.length) - prefix;
  while (suffix < room && was[was.length - 1 - suffix] === now[now.length - 1 - suffix]) suffix += 1;
  while (suffix > 0 && !(edge(was, was.length - suffix) && edge(now, now.length - suffix))) suffix -= 1;
  return { prefix, suffix };
}

export interface EditRequest {
  find: string;
  replace: string;
  /** Which match, counting from 1, when the passage appears more than once. */
  occurrence?: number;
  /** Every match. */
  all?: boolean;
}

export type Mode = { kind: "edit" } | { kind: "suggest"; id: () => string; at: string };

export class EditRefused extends Error {}

/** The properties of the paragraph a cell sits in. */
function paragraphAt(flat: Flat, index: number): ParaProps {
  for (let i = Math.min(index, flat.cells.length - 1); i >= 0; i -= 1) {
    const cell = flat.cells[i]!;
    if (cell.kind === "brk") return cell.para;
  }
  return flat.head;
}

/** The emphasis a new word should wear: the first word it replaces, or the one it follows. */
function emphasisAt(flat: Flat, removed: Hit, insertAt: number): ProseMark[] {
  const pick = (cell: Cell | undefined) =>
    cell?.kind === "ch" ? cell.marks.filter((m) => EMPHASIS.has(m.type)) : null;
  for (let i = removed.start; i < removed.end; i += 1) {
    const marks = pick(flat.cells[i]);
    if (marks) return marks;
  }
  return pick(flat.cells[insertAt - 1]) ?? pick(flat.cells[insertAt]) ?? [];
}

/** One change, in place: `hit` is a range of cells, `replacement` what goes there. */
function applyOne(flat: Flat, hit: Hit, replacement: string, mode: Mode): void {
  const range = flat.cells.slice(hit.start, hit.end);
  if (range.some(pending)) {
    throw new EditRefused(
      "that passage overlaps a suggestion still waiting to be accepted or rejected; it has to be settled in Brigid first",
    );
  }

  const was = range.map((c) => (c.kind === "brk" ? BREAK : c.ch));
  const now = [...normalizeBreaks(replacement)];
  const { prefix, suffix } = trimCommon(was, now);
  const removed: Hit = { start: hit.start + prefix, end: hit.end - suffix };
  const added = now.slice(prefix, now.length - suffix);
  if (removed.start === removed.end && added.length === 0) return;

  const insertAt = removed.end;
  const emphasis = emphasisAt(flat, removed, insertAt);
  const quoted = paragraphAt(flat, insertAt).blockquote;
  const stamp = mode.kind === "suggest" ? { id: mode.id(), at: mode.at } : null;

  const fresh: Cell[] = added.map((ch) =>
    ch === BREAK
      ? { kind: "brk", para: { ...(quoted ? { blockquote: true } : {}), ...(stamp ? { split: stamp } : {}) } }
      : { kind: "ch", ch, marks: stamp ? [...emphasis, { type: "ins", ...stamp }] : [...emphasis] },
  );

  if (!stamp) {
    flat.cells.splice(removed.start, removed.end - removed.start, ...fresh);
    return;
  }
  for (let i = removed.start; i < removed.end; i += 1) {
    const cell = flat.cells[i]!;
    if (cell.kind === "brk") cell.para = { ...cell.para, join: stamp };
    else cell.marks = [...cell.marks, { type: "del", ...stamp }];
  }
  flat.cells.splice(insertAt, 0, ...fresh);
}

export interface EditOutcome {
  doc: ProseDoc;
  /** How many places changed, per request, in order. */
  changed: number[];
}

/**
 * Apply edits one after another, each seeing the result of the last. All or
 * nothing: one that can't be placed refuses the lot, so a section is never left
 * half-revised.
 */
export function applyEdits(doc: ProseDoc, edits: readonly EditRequest[], mode: Mode): EditOutcome {
  let current = doc;
  const changed: number[] = [];
  edits.forEach((edit, n) => {
    const label = edits.length > 1 ? `edit ${n + 1}: ` : "";
    if (!edit.find.trim()) throw new EditRefused(`${label}"find" is empty — quote the passage to change`);
    const flat = flatten(current);
    const hits = findAll(flat, edit.find);
    if (hits.length === 0) {
      throw new EditRefused(
        `${label}could not find ${JSON.stringify(clip(edit.find))} in this section as it stands (quote it exactly, without emphasis markers)`,
      );
    }
    let chosen: Hit[];
    if (edit.all) chosen = hits;
    else if (edit.occurrence !== undefined) {
      const hit = hits[edit.occurrence - 1];
      if (!hit) throw new EditRefused(`${label}asked for occurrence ${edit.occurrence}, but there are ${hits.length}`);
      chosen = [hit];
    } else if (hits.length > 1) {
      throw new EditRefused(
        `${label}${JSON.stringify(clip(edit.find))} appears ${hits.length} times; quote more around it, or give "occurrence" or "all"`,
      );
    } else chosen = hits;

    // Right to left, so the positions of the earlier matches still hold.
    for (const hit of [...chosen].sort((a, b) => b.start - a.start)) applyOne(flat, hit, edit.replace, mode);
    current = rebuild(flat);
    changed.push(chosen.length);
  });
  return { doc: current, changed };
}

const clip = (s: string) => (s.length > 80 ? `${s.slice(0, 77)}…` : s);

/* ------------------------------------------------------------- reading -- */

function emphasize(text: string, marks: readonly ProseMark[] | undefined): string {
  const has = (t: string) => (marks ?? []).some((m) => m.type === t);
  let out = text;
  if (has("underline")) out = `<u>${out}</u>`;
  if (has("strong") && has("em")) out = `***${out}***`;
  else if (has("strong")) out = `**${out}**`;
  else if (has("em")) out = `*${out}*`;
  return out;
}

/**
 * A section as the assistant reads it: blank lines between paragraphs, emphasis
 * as Markdown, a block quote with "> ".
 *
 * As it stands by default — clean prose, the text that can be quoted back to
 * change it. With suggestions, the pending changes are shown inline in
 * CriticMarkup, the plain-text notation for tracked changes: {++added++},
 * {--removed--}.
 */
export function renderProse(doc: ProseDoc, withSuggestions: boolean): string {
  const source = withSuggestions ? doc : baseDoc(doc);
  return source.content
    .map((p) => {
      let line = "";
      if (withSuggestions && p.split) line += "{++¶++}";
      if (withSuggestions && p.join) line += "{--¶--}";
      for (const run of p.content ?? []) {
        const shown = emphasize(run.text, run.marks);
        const ins = run.marks?.some((m) => m.type === "ins");
        const del = run.marks?.some((m) => m.type === "del");
        line += withSuggestions && ins ? `{++${shown}++}` : withSuggestions && del ? `{--${shown}--}` : shown;
      }
      return p.blockquote ? `> ${line}` : line;
    })
    .join("\n\n");
}

/** The pending suggestions in a section, one line each, for the assistant to see what is waiting. */
export function describeSuggestions(doc: ProseDoc): string[] {
  return suggestionsIn(doc).map((s) => {
    const what =
      s.kind === "replace"
        ? `replace ${JSON.stringify(s.removed)} with ${JSON.stringify(s.added)}`
        : s.kind === "add"
          ? `add ${JSON.stringify(s.added)}`
          : s.kind === "delete"
            ? `delete ${JSON.stringify(s.removed)}`
            : `change emphasis of ${JSON.stringify(s.added)}`;
    return `${what} (paragraph ${s.paragraph + 1}${s.at ? `, ${s.at.slice(0, 10)}` : ""})`;
  });
}

/**
 * Runs from a line of Markdown-ish text: ***both***, **bold**, *italic*. Only
 * the forms reading produces, so what was read can be written back the same
 * way; an asterisk that opens nothing stays an asterisk.
 */
export function runsFromMarkdown(line: string): ProseText[] {
  const runs: ProseText[] = [];
  const pattern = /\*\*\*(?=\S)([^*]+?)\*\*\*|\*\*(?=\S)([^*]+?)\*\*|\*(?=\S)([^*]+?)\*/g;
  let last = 0;
  for (const match of line.matchAll(pattern)) {
    const at = match.index ?? 0;
    if (at > last) runs.push({ type: "text", text: line.slice(last, at) });
    const [, both, strong, em] = match;
    const marks: ProseMark[] = both
      ? [{ type: "strong" }, { type: "em" }]
      : strong
        ? [{ type: "strong" }]
        : [{ type: "em" }];
    runs.push({ type: "text", text: (both ?? strong ?? em)!, marks });
    last = at + match[0].length;
  }
  if (last < line.length) runs.push({ type: "text", text: line.slice(last) });
  return runs;
}

/** Paragraphs from text the assistant wrote, for a new section. */
export function proseFromText(text: string): ProseDoc {
  const paragraphs = normalizeBreaks(text.trim()).split(BREAK).filter((p) => p.trim() !== "");
  return normalizeProse({
    type: "doc",
    content: paragraphs.map((t) => {
      const quoted = t.startsWith("> ");
      return {
        type: "paragraph",
        content: runsFromMarkdown(quoted ? t.slice(2) : t),
        ...(quoted ? { blockquote: true } : {}),
      } as ProseParagraph;
    }),
  });
}
