import { randomBytes } from "node:crypto";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { generateKeyBetween } from "fractional-indexing";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { asProseDoc, countWords, suggestionsIn } from "@brigid/shared";
import type { ProseDoc } from "@brigid/shared";
import { blocks, templates, workLevels, works } from "@brigid/db";
import { db } from "../db.js";
import { extractText } from "../blocks/text.js";
import { isBeingEdited } from "../blocks/editing.js";
import { allows, resolveKey } from "./keys.js";
import type { Access, KeyGrant } from "./keys.js";
import {
  EditRefused,
  applyEdits,
  describeSuggestions,
  proseFromText,
  renderProse,
} from "./prose-ops.js";

/**
 * Brigid over MCP: a manuscript, reachable from a conversation.
 *
 * An assistant holding a key can find a manuscript, see its outline, read any
 * or all of it, and — if the key allows — change it, either outright or as
 * suggestions the writer accepts or rejects in Brigid. Suggestions are made of
 * the same marks the editor's suggesting mode makes, so nothing downstream can
 * tell who proposed them, and none of them moves a word count until accepted.
 *
 * Stateless: every request builds its server from the key it carries. There is
 * nothing to keep between calls but the manuscript, and that is in the
 * database.
 */

/** How much prose one read hands back before saying where to pick up. */
const READ_WORD_LIMIT = 40_000;

class ToolError extends Error {}

interface Section {
  id: string;
  workId: string;
  parentId: string | null;
  sortKey: string;
  label: string | null;
  content: unknown;
  wordCount: number;
  /** Exactly as stored, to the microsecond — a JavaScript Date would round it and never match. */
  version: string;
  structural: boolean;
}

const sectionColumns = {
  id: blocks.id,
  workId: blocks.workId,
  parentId: blocks.parentId,
  sortKey: blocks.sortKey,
  label: blocks.label,
  content: blocks.content,
  wordCount: blocks.wordCount,
  version: sql<string>`${blocks.updatedAt}::text`,
  structural: sql<boolean>`coalesce((${templates.formatSettings} ->> 'structural')::boolean, true)`,
};

/** The manuscripts a key can reach. */
async function reachableWorks(grant: KeyGrant) {
  const rows = await db
    .select({
      id: works.id,
      title: works.title,
      subtitle: works.subtitle,
      authorFirstName: works.authorFirstName,
      authorLastName: works.authorLastName,
      archivedAt: works.archivedAt,
    })
    .from(works)
    .where(grant.workId ? eq(works.id, grant.workId) : undefined)
    .orderBy(asc(works.title));
  return rows;
}

/**
 * The manuscript a tool call means: by id, by title, or — when the key reaches
 * only one — the one it reaches.
 */
async function resolveWork(grant: KeyGrant, ref: string | undefined) {
  const all = await reachableWorks(grant);
  if (!ref) {
    if (all.length === 1) return all[0]!;
    throw new ToolError(`say which manuscript: ${all.map((w) => JSON.stringify(w.title)).join(", ")}`);
  }
  const wanted = ref.trim().toLowerCase();
  const exact = all.filter((w) => w.id === ref.trim() || w.title.toLowerCase() === wanted);
  if (exact.length === 1) return exact[0]!;
  const partial = all.filter((w) => w.id.startsWith(wanted) || w.title.toLowerCase().includes(wanted));
  if (partial.length === 1) return partial[0]!;
  if (partial.length === 0) throw new ToolError(`no manuscript matches ${JSON.stringify(ref)}`);
  throw new ToolError(`${JSON.stringify(ref)} could be ${partial.map((w) => JSON.stringify(w.title)).join(" or ")}`);
}

async function sectionsOf(workId: string): Promise<Section[]> {
  return db
    .select(sectionColumns)
    .from(blocks)
    .innerJoin(templates, eq(templates.id, blocks.formatId))
    .where(eq(blocks.workId, workId))
    .orderBy(asc(blocks.sortKey));
}

/**
 * A section by its id, or by the first characters of it as the outline shows
 * them — eight is plenty to be unique in a manuscript, and far kinder to a
 * conversation than thirty-six.
 */
async function resolveSection(grant: KeyGrant, ref: string): Promise<Section> {
  const wanted = ref.trim().toLowerCase();
  if (!/^[0-9a-f-]{6,36}$/.test(wanted)) {
    throw new ToolError(`${JSON.stringify(ref)} is not a section id; the outline lists them`);
  }
  const rows = await db
    .select(sectionColumns)
    .from(blocks)
    .innerJoin(templates, eq(templates.id, blocks.formatId))
    .where(
      and(
        sql`${blocks.id}::text LIKE ${`${wanted}%`}`,
        grant.workId ? eq(blocks.workId, grant.workId) : undefined,
      ),
    )
    .limit(2);
  if (rows.length === 0) throw new ToolError(`no section ${JSON.stringify(ref)} in a manuscript this key reaches`);
  if (rows.length > 1) throw new ToolError(`${JSON.stringify(ref)} matches more than one section; give more of the id`);
  return rows[0]!;
}

const shortId = (id: string) => id.slice(0, 8);

/** The children of each section, in order, keyed by parent ("" for the top). */
function tree(sections: readonly Section[]): Map<string, Section[]> {
  const byParent = new Map<string, Section[]>();
  for (const s of sections) {
    const key = s.parentId ?? "";
    const held = byParent.get(key) ?? [];
    held.push(s);
    byParent.set(key, held);
  }
  for (const held of byParent.values()) held.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
  return byParent;
}

/** Depth-first, the order the manuscript reads in. */
function inReadingOrder(byParent: Map<string, Section[]>, from = ""): { section: Section; depth: number }[] {
  const out: { section: Section; depth: number }[] = [];
  const walk = (parent: string, depth: number) => {
    for (const s of byParent.get(parent) ?? []) {
      out.push({ section: s, depth });
      walk(s.id, depth + 1);
    }
  };
  walk(from, 0);
  return out;
}

function docOf(section: Section): ProseDoc {
  return asProseDoc(section.content) ?? { type: "doc", content: [] };
}

/**
 * Save a section's new prose, deriving its text and count the way the editor's
 * save does.
 *
 * Only if nobody saved it in between: the editor autosaves, and a change read
 * from one version and written over a newer one would take the writer's last
 * few sentences with it.
 */
async function saveProse(section: Section, doc: ProseDoc): Promise<number> {
  // The editor saves the whole section from the copy it opened with, so a
  // change made under it would be written over at its next keystroke — and
  // reported here as made. Better to say so now than to lose it quietly.
  if (isBeingEdited(section.id)) {
    throw new ToolError(
      `the writer has "${section.label?.trim() || "this section"}" open in Brigid's editor right now, so nothing was changed — the editor's next save would have written over it. Ask them to close the section (Done, or Esc), then send the same changes again.`,
    );
  }
  const text = extractText(doc);
  const wordCount = countWords(text);
  const updated = await db
    .update(blocks)
    .set({ content: doc as unknown as Record<string, unknown>, contentText: text, wordCount, updatedAt: new Date() })
    .where(and(eq(blocks.id, section.id), sql`${blocks.updatedAt} = ${section.version}::timestamptz`))
    .returning({ id: blocks.id });
  if (updated.length === 0) {
    throw new ToolError("the section changed while this edit was being made — read it again and retry");
  }
  return wordCount;
}

const text = (body: string) => ({ content: [{ type: "text" as const, text: body }] });

/**
 * Every tool answers in prose, and a refusal is an answer too — returned as a
 * tool error the assistant can read and act on, never a protocol failure.
 */
function guarded<A>(run: (args: A) => Promise<string>) {
  return async (args: A) => {
    try {
      return text(await run(args));
    } catch (err) {
      if (err instanceof ToolError || err instanceof EditRefused) return { ...text(err.message), isError: true };
      throw err;
    }
  };
}

function requireAccess(grant: KeyGrant, needed: Access) {
  if (!allows(grant, needed)) throw new ToolError(`this key may only ${grant.access}`);
}

const editShape = z.object({
  find: z
    .string()
    .describe(
      "The passage to change, quoted exactly as the section reads (without * or ** emphasis markers). A blank line in it means a paragraph break.",
    ),
  replace: z
    .string()
    .describe("What goes in its place. Empty to delete. A blank line opens a new paragraph."),
  occurrence: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Which match, counting from 1, if the passage appears more than once."),
  all: z.boolean().optional().describe("Change every match."),
});

export function buildMcpServer(grant: KeyGrant): McpServer {
  const server = new McpServer(
    { name: "brigid", version: "0.1.0" },
    {
      instructions:
        "Brigid is the writer's manuscript application. Start with list_manuscripts, then get_outline to see the sections and their ids, then read_sections. " +
        "Change prose by quoting the passage to change: suggest_changes proposes edits the writer accepts or rejects in Brigid, edit_sections changes the text outright. " +
        "Prefer suggestions unless the writer asks for direct edits. The writer's words are theirs: change only what was asked. " +
        "A section the writer has open in Brigid's editor can't be changed until they close it; the tool says so when that happens, and nothing was changed.",
    },
  );

  server.registerTool(
    "list_manuscripts",
    {
      description: "The manuscripts this key can reach, with their ids, authors and word counts.",
      annotations: { readOnlyHint: true },
    },
    guarded(async () => {
      const all = await reachableWorks(grant);
      if (all.length === 0) return "No manuscripts.";
      const counts = await db
        .select({ workId: blocks.workId, words: sql<number>`sum(${blocks.wordCount})::int` })
        .from(blocks)
        .where(inArray(blocks.workId, all.map((w) => w.id)))
        .groupBy(blocks.workId);
      const words = new Map(counts.map((c) => [c.workId, c.words]));
      return all
        .map((w) => {
          const author = [w.authorFirstName, w.authorLastName].filter(Boolean).join(" ");
          return [
            `- ${w.title}${w.subtitle ? `: ${w.subtitle}` : ""}`,
            author ? ` by ${author}` : "",
            ` — ${(words.get(w.id) ?? 0).toLocaleString("en-US")} words`,
            w.archivedAt ? " (archived)" : "",
            ` [id ${w.id}]`,
          ].join("");
        })
        .join("\n") + `\n\nThis key may ${grant.access === "read" ? "read" : grant.access === "suggest" ? "read and suggest changes" : "read, suggest and edit"}.`;
    }),
  );

  server.registerTool(
    "get_outline",
    {
      description:
        "A manuscript's sections in reading order, nested as they are in Brigid (chapters holding scenes, and so on), each with its short id, level, word count and any pending suggestions. A section's own text comes before its subsections.",
      inputSchema: {
        manuscript: z.string().optional().describe("Title or id. Optional when the key reaches one manuscript."),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ manuscript }: { manuscript?: string }) => {
      const work = await resolveWork(grant, manuscript);
      const [sections, levels] = await Promise.all([
        sectionsOf(work.id),
        db.select().from(workLevels).where(eq(workLevels.workId, work.id)),
      ]);
      const levelName = new Map(levels.map((l) => [l.depth, l.name]));
      const lines = inReadingOrder(tree(sections)).map(({ section, depth }) => {
        const indent = "  ".repeat(depth);
        if (!section.structural) return `${indent}- [${shortId(section.id)}] ${section.label ?? "Title page"} (title page)`;
        const pendingCount = suggestionsIn(docOf(section)).length;
        const level = levelName.get(depth) ?? `level ${depth + 1}`;
        return [
          `${indent}- [${shortId(section.id)}] ${section.label?.trim() || "(untitled)"}`,
          ` — ${level}, ${section.wordCount.toLocaleString("en-US")} words`,
          pendingCount ? `, ${pendingCount} pending suggestion${pendingCount === 1 ? "" : "s"}` : "",
        ].join("");
      });
      const total = sections.reduce((sum, s) => sum + s.wordCount, 0);
      return `${work.title} — ${total.toLocaleString("en-US")} words\n\n${lines.join("\n") || "(no sections)"}`;
    }),
  );

  server.registerTool(
    "read_sections",
    {
      description:
        "Read prose. Give section ids to read those (with their subsections, unless include_subsections is false), or none to read the whole manuscript. " +
        "Text is the manuscript as it stands, emphasis as Markdown; with show_suggestions, pending changes appear inline as {++added++} and {--removed--}.",
      inputSchema: {
        manuscript: z.string().optional().describe("Title or id. Needed only to read a whole manuscript when the key reaches several."),
        sections: z.array(z.string()).optional().describe("Section ids from get_outline. Omit for the whole manuscript."),
        include_subsections: z.boolean().optional().describe("Default true."),
        show_suggestions: z.boolean().optional().describe("Show pending suggestions inline. Default false."),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(
      async (args: {
        manuscript?: string;
        sections?: string[];
        include_subsections?: boolean;
        show_suggestions?: boolean;
      }) => {
        const nested = args.include_subsections !== false;
        const showSuggestions = args.show_suggestions === true;

        let workId: string;
        let roots: Section[] | null = null;
        if (args.sections?.length) {
          roots = [];
          for (const ref of args.sections) roots.push(await resolveSection(grant, ref));
          workId = roots[0]!.workId;
          if (roots.some((r) => r.workId !== workId)) throw new ToolError("read one manuscript at a time");
        } else {
          workId = (await resolveWork(grant, args.manuscript)).id;
        }

        const all = await sectionsOf(workId);
        const byParent = tree(all);
        const order: { section: Section; depth: number }[] = [];
        const seen = new Set<string>();
        const add = (s: Section, depth: number) => {
          if (seen.has(s.id)) return;
          seen.add(s.id);
          order.push({ section: s, depth });
        };
        if (roots) {
          for (const root of roots) {
            add(root, 0);
            if (nested) for (const sub of inReadingOrder(byParent, root.id)) add(sub.section, sub.depth + 1);
          }
        } else {
          for (const entry of inReadingOrder(byParent)) add(entry.section, entry.depth);
        }

        const parts: string[] = [];
        let words = 0;
        for (let i = 0; i < order.length; i += 1) {
          const { section, depth } = order[i]!;
          if (!section.structural) continue;
          if (words > 0 && words + section.wordCount > READ_WORD_LIMIT) {
            parts.push(
              `[Stopped at about ${words.toLocaleString("en-US")} words. Continue from section ${shortId(section.id)}; ask for the rest by id.]`,
            );
            break;
          }
          const doc = docOf(section);
          const heading = `${"#".repeat(Math.min(depth + 2, 6))} ${section.label?.trim() || "(untitled)"} [${shortId(section.id)}]`;
          const pending = showSuggestions ? describeSuggestions(doc) : [];
          const body = renderProse(doc, showSuggestions) || "(no text)";
          parts.push(
            [heading, body, pending.length ? `Pending suggestions:\n${pending.map((p) => `- ${p}`).join("\n")}` : ""]
              .filter(Boolean)
              .join("\n\n"),
          );
          words += section.wordCount;
        }
        return parts.join("\n\n") || "Nothing to read there.";
      },
    ),
  );

  if (allows(grant, "suggest")) {
    server.registerTool(
      "suggest_changes",
      {
        description:
          "Propose changes to one section's prose for the writer to accept or reject in Brigid. Nothing in the manuscript changes, and no word count moves, until they accept. " +
          "Each change quotes a passage and gives its replacement; only the words that actually differ are marked.",
        inputSchema: {
          section: z.string().describe("Section id from get_outline."),
          changes: z.array(editShape).min(1),
        },
      },
      guarded(async ({ section: ref, changes }: { section: string; changes: z.infer<typeof editShape>[] }) => {
        requireAccess(grant, "suggest");
        const section = await resolveSection(grant, ref);
        if (!section.structural) throw new ToolError("that is the title page; it has no prose to change");
        const at = new Date().toISOString();
        const { doc, changed } = applyEdits(docOf(section), changes, {
          kind: "suggest",
          at,
          id: () => randomBytes(6).toString("hex"),
        });
        await saveProse(section, doc);
        const total = changed.reduce((a, b) => a + b, 0);
        return `Suggested ${total} change${total === 1 ? "" : "s"} in "${section.label ?? shortId(section.id)}". They are waiting in Brigid for the writer to accept or reject.`;
      }),
    );
  }

  if (allows(grant, "edit")) {
    server.registerTool(
      "edit_sections",
      {
        description:
          "Change one section's prose directly. Each edit quotes a passage and gives its replacement; emphasis around it is kept. The edits are applied in order, all or none. " +
          "Use only when the writer wants the text changed outright; otherwise suggest_changes.",
        inputSchema: {
          section: z.string().describe("Section id from get_outline."),
          edits: z.array(editShape).min(1),
        },
        annotations: { destructiveHint: true },
      },
      guarded(async ({ section: ref, edits }: { section: string; edits: z.infer<typeof editShape>[] }) => {
        requireAccess(grant, "edit");
        const section = await resolveSection(grant, ref);
        if (!section.structural) throw new ToolError("that is the title page; it has no prose to change");
        const { doc, changed } = applyEdits(docOf(section), edits, { kind: "edit" });
        const words = await saveProse(section, doc);
        const total = changed.reduce((a, b) => a + b, 0);
        return `Made ${total} change${total === 1 ? "" : "s"} in "${section.label ?? shortId(section.id)}", which is now ${words.toLocaleString("en-US")} words.`;
      }),
    );

    server.registerTool(
      "add_section",
      {
        description:
          "Add a new section of prose: after an existing section (same level), inside one (as its last subsection), or at the end of the manuscript. " +
          "Paragraphs are separated by blank lines; *italic* and **bold** become emphasis.",
        inputSchema: {
          manuscript: z.string().optional().describe("Title or id; needed only when adding at the end and the key reaches several."),
          after: z.string().optional().describe("Put it right after this section, at the same level."),
          inside: z.string().optional().describe("Put it as the last subsection of this section."),
          label: z.string().max(500).optional().describe("Its name in the outline."),
          text: z.string().describe("The prose."),
        },
      },
      guarded(
        async (args: { manuscript?: string; after?: string; inside?: string; label?: string; text: string }) => {
          requireAccess(grant, "edit");
          if (args.after && args.inside) throw new ToolError('give "after" or "inside", not both');
          const anchor = args.after
            ? await resolveSection(grant, args.after)
            : args.inside
              ? await resolveSection(grant, args.inside)
              : null;
          if (anchor && !anchor.structural && args.inside) throw new ToolError("nothing can go inside the title page");
          const workId = anchor?.workId ?? (await resolveWork(grant, args.manuscript)).id;
          const parentId = args.inside ? anchor!.id : args.after ? anchor!.parentId : null;

          const siblings = await db
            .select({ id: blocks.id, sortKey: blocks.sortKey })
            .from(blocks)
            .where(and(eq(blocks.workId, workId), parentId ? eq(blocks.parentId, parentId) : isNull(blocks.parentId)))
            .orderBy(asc(blocks.sortKey));
          let sortKey: string;
          if (args.after) {
            const at = siblings.findIndex((s) => s.id === anchor!.id);
            sortKey = generateKeyBetween(siblings[at]?.sortKey ?? null, siblings[at + 1]?.sortKey ?? null);
          } else {
            sortKey = generateKeyBetween(siblings[siblings.length - 1]?.sortKey ?? null, null);
          }

          const [format] = await db
            .select({ id: templates.id })
            .from(templates)
            .where(eq(templates.builtinKey, "regular-text"))
            .limit(1);
          if (!format) throw new ToolError("this Brigid has no Regular text format");

          const doc = proseFromText(args.text);
          const plain = extractText(doc);
          const [row] = await db
            .insert(blocks)
            .values({
              workId,
              parentId,
              sortKey,
              label: args.label?.trim() || null,
              formatId: format.id,
              content: doc as unknown as Record<string, unknown>,
              contentText: plain,
              wordCount: countWords(plain),
            })
            .returning({ id: blocks.id, wordCount: blocks.wordCount });
          return `Added section [${shortId(row!.id)}] "${args.label ?? "(untitled)"}", ${row!.wordCount.toLocaleString("en-US")} words.`;
        },
      ),
    );

    server.registerTool(
      "rename_section",
      {
        description: "Change a section's name in the outline.",
        inputSchema: {
          section: z.string().describe("Section id from get_outline."),
          label: z.string().max(500),
        },
      },
      guarded(async ({ section: ref, label }: { section: string; label: string }) => {
        requireAccess(grant, "edit");
        const section = await resolveSection(grant, ref);
        await db
          .update(blocks)
          .set({ label: label.trim() || null, updatedAt: new Date() })
          .where(eq(blocks.id, section.id));
        return `Renamed [${shortId(section.id)}] to "${label.trim()}".`;
      }),
    );
  }

  return server;
}

/** The key a request carries: in the Authorization header, or in the address for clients that can't set one. */
function tokenOf(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (header?.toLowerCase().startsWith("bearer ")) return header.slice(7).trim();
  const fromPath = (req.params as { key?: string } | undefined)?.key;
  return fromPath ?? null;
}

async function handle(req: FastifyRequest, reply: FastifyReply) {
  const token = tokenOf(req);
  const grant = token ? await resolveKey(token) : null;
  if (!grant) {
    return reply
      .status(401)
      .header("www-authenticate", 'Bearer realm="brigid"')
      .send({ error: "a Brigid key is needed: Settings → Conversation access" });
  }
  if (req.method !== "POST") {
    // Stateless: no stream to resume and no session to end.
    return reply.status(405).header("allow", "POST").send({ error: "POST only" });
  }

  const server = buildMcpServer(grant);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  reply.hijack();
  reply.raw.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  } catch (err) {
    req.log.error(err);
    if (!reply.raw.headersSent) {
      reply.raw.writeHead(500, { "content-type": "application/json" });
      reply.raw.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "internal error" }, id: null }));
    }
  }
}

export async function mcpRoutes(app: FastifyInstance): Promise<void> {
  app.route({ method: ["GET", "POST", "DELETE"], url: "/mcp", handler: handle });
  app.route({ method: ["GET", "POST", "DELETE"], url: "/mcp/:key", handler: handle });
}
