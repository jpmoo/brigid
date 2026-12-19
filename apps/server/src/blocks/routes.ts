import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { generateKeyBetween } from "fractional-indexing";
import { z } from "zod";
import { countWords } from "@brigid/shared";
import { blocks, templates, workLevels, works } from "@brigid/db";
import { authenticate, requireUser } from "../auth/middleware.js";
import { db } from "../db.js";
import { extractText } from "./text.js";
import { recordChange } from "./activity.js";
import { holdEditing, releaseEditing } from "./editing.js";
import { badRequest, conflict, notFound } from "../lib/errors.js";

/**
 * Where a new block lands, relative to the block the writer was on.
 *
 * `parent` is one level *shallower* — the new block becomes a sibling of the
 * reference's parent, placed just after it. It doesn't reparent anything; the
 * name matches how the outline reads rather than the tree operation.
 */
const PLACEMENTS = ["root", "sibling", "sibling-before", "child", "parent"] as const;
type Placement = (typeof PLACEMENTS)[number];

const createBody = z.object({
  relativeTo: z.string().uuid().nullable().optional(),
  placement: z.enum(PLACEMENTS).default("root"),
  formatId: z.string().uuid(),
  label: z.string().max(500).nullable().optional(),
});

interface Sibling {
  id: string;
  sortKey: string;
}

async function siblingsOf(
  tx: typeof db,
  workId: string,
  parentId: string | null,
): Promise<Sibling[]> {
  return tx
    .select({ id: blocks.id, sortKey: blocks.sortKey })
    .from(blocks)
    .where(
      and(
        eq(blocks.workId, workId),
        parentId === null ? isNull(blocks.parentId) : eq(blocks.parentId, parentId),
      ),
    )
    .orderBy(asc(blocks.sortKey));
}

/**
 * A key that sorts immediately after `afterId`, or at the end when it's null.
 * Fractional indexing means inserting or moving one block is a single-row
 * update — no renumbering of everything downstream.
 */
function keyAfter(siblings: readonly Sibling[], afterId: string | null): string {
  if (afterId === null) {
    const last = siblings[siblings.length - 1];
    return generateKeyBetween(last?.sortKey ?? null, null);
  }
  const index = siblings.findIndex((s) => s.id === afterId);
  if (index === -1) {
    const last = siblings[siblings.length - 1];
    return generateKeyBetween(last?.sortKey ?? null, null);
  }
  const current = siblings[index];
  const next = siblings[index + 1];
  return generateKeyBetween(current?.sortKey ?? null, next?.sortKey ?? null);
}

/** How deep a block sits, walking parents to the root. */
function depthOf(
  parentOf: ReadonlyMap<string, string | null>,
  id: string | null,
): number {
  let depth = 0;
  let cursor = id;
  const guard = new Set<string>();
  while (cursor && !guard.has(cursor)) {
    guard.add(cursor);
    depth += 1;
    cursor = parentOf.get(cursor) ?? null;
  }
  return depth;
}

/** Every descendant of `rootId`, deepest last. Used for cascade-free deletes. */
function descendantsOf(all: readonly { id: string; parentId: string | null }[], rootId: string) {
  const byParent = new Map<string, string[]>();
  for (const b of all) {
    if (!b.parentId) continue;
    const bucket = byParent.get(b.parentId);
    if (bucket) bucket.push(b.id);
    else byParent.set(b.parentId, [b.id]);
  }
  const out: string[] = [];
  const stack = [rootId];
  while (stack.length) {
    const id = stack.pop();
    if (id === undefined) break;
    for (const child of byParent.get(id) ?? []) {
      out.push(child);
      stack.push(child);
    }
  }
  return out;
}

/** The work's front matter, if it has any — at most one, by the rule above. */
async function frontMatterOf(
  handle: typeof db,
  workId: string,
): Promise<{ id: string } | null> {
  const rows = await handle
    .select({ id: blocks.id })
    .from(blocks)
    .innerJoin(templates, eq(templates.id, blocks.formatId))
    .where(
      and(
        eq(blocks.workId, workId),
        sql`(${templates.formatSettings} ->> 'structural')::boolean IS FALSE`,
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

export async function blocksRoutes(app: FastifyInstance): Promise<void> {
  app.addHook("preHandler", authenticate);

  app.get("/works/:workId/blocks", async (req) => {
    requireUser(req);
    const { workId } = z.object({ workId: z.string().uuid() }).parse(req.params);

    const rows = await db
      .select()
      .from(blocks)
      .where(eq(blocks.workId, workId))
      .orderBy(asc(blocks.sortKey));

    return { blocks: rows };
  });

  /**
   * The editor's claim on a section, taken when it opens and renewed while it
   * stays open. Answers with the section as stored, so the editor starts from
   * what is really there rather than from a copy loaded minutes ago.
   */
  const holderBody = z.object({ holder: z.string().min(8).max(64) });
  app.post("/blocks/:id/editing", async (req) => {
    requireUser(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { holder } = holderBody.parse(req.body);
    const unbroken = holdEditing(id, holder);
    const [block] = await db.select().from(blocks).where(eq(blocks.id, id)).limit(1);
    if (!block) {
      releaseEditing(id, holder);
      throw notFound("block");
    }
    return { block, unbroken };
  });

  app.delete("/blocks/:id/editing", async (req) => {
    requireUser(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { holder } = holderBody.parse(req.body ?? {});
    releaseEditing(id, holder);
    return { ok: true };
  });

  app.post("/works/:workId/blocks", async (req, reply) => {
    requireUser(req);
    const { workId } = z.object({ workId: z.string().uuid() }).parse(req.params);
    const body = createBody.parse(req.body);

    const [work] = await db.select({ id: works.id }).from(works).where(eq(works.id, workId)).limit(1);
    if (!work) throw notFound("work");

    const [format] = await db
      .select({
        id: templates.id,
        category: templates.category,
        settings: templates.formatSettings,
      })
      .from(templates)
      .where(eq(templates.id, body.formatId))
      .limit(1);
    if (!format) throw notFound("format template");
    if (format.category !== "block-format") {
      throw badRequest("a block's format must be a block-format template, not a break");
    }

    /**
     * A manuscript has one title page, and it comes first.
     *
     * Front matter is what a format says isn't part of the structure. There is
     * only ever one of it, and its place is the top — a second would be a page
     * the manuscript doesn't have, and one further down would be a title page
     * in the middle of the writing.
     */
    const isFrontMatter = format.settings?.structural === false;
    if (isFrontMatter && (await frontMatterOf(db, workId))) {
      throw conflict("this manuscript already has a title page");
    }

    const created = await db.transaction(async (tx) => {
      let parentId: string | null = null;
      let afterId: string | null = null;

      // Front matter goes to the very top whatever was asked for: there is one
      // right place for it, so there is nothing to decide.
      if (isFrontMatter) {
        const roots = await siblingsOf(tx as unknown as typeof db, workId, null);
        const sortKey = generateKeyBetween(null, roots[0]?.sortKey ?? null);
        const [row] = await tx
          .insert(blocks)
          .values({ workId, parentId: null, sortKey, formatId: body.formatId, label: body.label ?? null })
          .returning();
        return row;
      }

      if (body.placement !== "root") {
        if (!body.relativeTo) throw badRequest(`placement '${body.placement}' needs relativeTo`);
        const [ref] = await tx
          .select({ id: blocks.id, parentId: blocks.parentId, workId: blocks.workId })
          .from(blocks)
          .where(eq(blocks.id, body.relativeTo))
          .limit(1);
        if (!ref || ref.workId !== workId) throw notFound("reference block");

        if (body.placement === "child") {
          // Front matter sits outside the level structure, so nothing can be
          // nested beneath it — a chapter under a title page is meaningless.
          const [refFormat] = await tx
            .select({ formatSettings: templates.formatSettings })
            .from(templates)
            .innerJoin(blocks, eq(blocks.formatId, templates.id))
            .where(eq(blocks.id, ref.id))
            .limit(1);
          if (refFormat && refFormat.formatSettings?.structural === false) {
            throw badRequest("that block isn't part of the structure, so it can't hold one");
          }
        }

        if (body.placement === "sibling") {
          parentId = ref.parentId;
          afterId = ref.id;
        } else if (body.placement === "sibling-before") {
          parentId = ref.parentId;
          // Whatever currently precedes the reference, or the head of the list.
          const siblings = await siblingsOf(tx as unknown as typeof db, workId, ref.parentId);
          const at = siblings.findIndex((sib) => sib.id === ref.id);
          afterId = at > 0 ? (siblings[at - 1]?.id ?? null) : null;
          if (at === 0) {
            // Nothing before it: take a key ahead of the current first.
            const first = siblings[0];
            const sortKey = generateKeyBetween(null, first?.sortKey ?? null);
            const [row] = await tx
              .insert(blocks)
              .values({
                workId,
                parentId: ref.parentId,
                sortKey,
                label: body.label ?? null,
                formatId: body.formatId,
                content: null,
                contentText: "",
                wordCount: 0,
              })
              .returning();
            return row;
          }
        } else if (body.placement === "child") {
          parentId = ref.id;
          afterId = null;
        } else {
          // 'parent': one level shallower, immediately after the reference's parent.
          if (!ref.parentId) throw badRequest("that block is already at the top level");
          const [refParent] = await tx
            .select({ id: blocks.id, parentId: blocks.parentId })
            .from(blocks)
            .where(eq(blocks.id, ref.parentId))
            .limit(1);
          if (!refParent) throw notFound("parent block");
          parentId = refParent.parentId;
          afterId = refParent.id;
        }
      }

      const siblings = await siblingsOf(tx as unknown as typeof db, workId, parentId);
      const sortKey = keyAfter(siblings, afterId);

      const [row] = await tx
        .insert(blocks)
        .values({
          workId,
          parentId,
          sortKey,
          label: body.label ?? null,
          formatId: body.formatId,
          content: null,
          contentText: "",
          wordCount: 0,
        })
        .returning();
      return row;
    });

    if (!created) throw badRequest("could not create the block");
    reply.status(201);
    return { block: created };
  });

  app.patch("/blocks/:id", async (req) => {
    requireUser(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z
      .object({
        label: z.string().max(500).nullable().optional(),
        formatId: z.string().uuid().optional(),
        content: z.record(z.unknown()).nullable().optional(),
        options: z
          .object({
            wordCount: z.enum(["continue", "restart"]).optional(),
            countBreakWords: z.boolean().optional(),
            pageNumbering: z.enum(["continue", "restart"]).optional(),
            startPageNumber: z.number().int().min(1).max(100000).optional(),
          })
          .nullable()
          .optional(),
        baseUpdatedAt: z.string().datetime({ offset: true }).optional(),
      })
      .parse(req.body);

    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (body.label !== undefined) patch.label = body.label;
    if (body.formatId !== undefined) {
      // The other way a second title page could appear: not by adding one, but
      // by making an existing block into one.
      const [next] = await db
        .select({ settings: templates.formatSettings })
        .from(templates)
        .where(eq(templates.id, body.formatId))
        .limit(1);
      if (next?.settings?.structural === false) {
        const [self] = await db.select({ workId: blocks.workId }).from(blocks).where(eq(blocks.id, id)).limit(1);
        const front = self ? await frontMatterOf(db, self.workId) : null;
        if (front && front.id !== id) throw conflict("this manuscript already has a title page");
      }
      patch.formatId = body.formatId;
    }
    if (body.options !== undefined) patch.options = body.options;
    if (body.content !== undefined) {
      // Word count is derived here rather than trusted from the client, so the
      // stored number and the manuscript total can't drift.
      const text = body.content ? extractText(body.content) : "";
      patch.content = body.content;
      patch.contentText = text;
      patch.wordCount = countWords(text);
    }

    /**
     * The previous text, so the change can be weighed before it is lost.
     *
     * Read only when the content is actually being replaced — the same endpoint
     * carries renames and format changes, and neither is writing.
     */
    const [was] =
      body.content !== undefined
        ? await db
            .select({ workId: blocks.workId, text: blocks.contentText })
            .from(blocks)
            .where(eq(blocks.id, id))
            .limit(1)
        : [];

    /**
     * Content made from an older copy would write over whatever arrived since —
     * a suggestion from a conversation, most likely. Compared to the
     * millisecond, which is all a browser's copy of the time holds.
     */
    const where = body.baseUpdatedAt
      ? and(
          eq(blocks.id, id),
          sql`date_trunc('milliseconds', ${blocks.updatedAt}) = ${body.baseUpdatedAt}::timestamptz`,
        )
      : eq(blocks.id, id);
    const [updated] = await db.update(blocks).set(patch).where(where).returning();
    if (!updated) {
      if (body.baseUpdatedAt) {
        const [exists] = await db.select({ id: blocks.id }).from(blocks).where(eq(blocks.id, id)).limit(1);
        if (exists) throw conflict("this section changed since it was loaded");
      }
      throw notFound("block");
    }
    if (was) await recordChange(was.workId, was.text, updated.contentText);
    return { block: updated };
  });

  /**
   * Move a block. The break rendered before it is derived from its depth, so a
   * move to a different indentation changes the manuscript's punctuation without
   * this endpoint knowing anything about breaks.
   */
  app.post("/blocks/:id/move", async (req) => {
    requireUser(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z
      .object({
        parentId: z.string().uuid().nullable(),
        afterId: z.string().uuid().nullable().default(null),
      })
      .parse(req.body);

    const moved = await db.transaction(async (tx) => {
      const [block] = await tx
        .select({ id: blocks.id, workId: blocks.workId })
        .from(blocks)
        .where(eq(blocks.id, id))
        .limit(1);
      if (!block) throw notFound("block");

      const all = await tx
        .select({ id: blocks.id, parentId: blocks.parentId, formatId: blocks.formatId })
        .from(blocks)
        .where(eq(blocks.workId, block.workId));
      const parentOf = new Map(all.map((b) => [b.id, b.parentId]));

      if (body.parentId) {
        // Dropping a block inside its own subtree would orphan the whole branch
        // from the root, and buildOutline would silently reparent it.
        if (body.parentId === id || descendantsOf(all, id).includes(body.parentId)) {
          throw badRequest("a block can't be moved inside itself");
        }
      }

      // A move reorders; it never re-levels. A scene stays a scene and a
      // chapter stays a chapter, whatever the client asked for.
      const wasAt = depthOf(parentOf, parentOf.get(id) ?? null);
      const goingTo = depthOf(parentOf, body.parentId);
      if (wasAt !== goingTo) {
        throw badRequest("a block can only be moved among positions at its own level");
      }

      // Front matter sits outside the ordering entirely.
      const [format] = await tx
        .select({ formatSettings: templates.formatSettings })
        .from(templates)
        .where(eq(templates.id, all.find((b) => b.id === id)?.formatId ?? ""))
        .limit(1);
      if (format?.formatSettings?.structural === false) {
        throw badRequest("that block isn't part of the structure, so it can't be reordered");
      }

      // Nothing goes above the title page. The client won't offer it, but the
      // rule belongs where it can't be got round.
      if (body.afterId === null && body.parentId === null) {
        const front = await frontMatterOf(tx as unknown as typeof db, block.workId);
        if (front && front.id !== id) {
          throw badRequest("the title page stays at the top");
        }
      }

      const siblings = (await siblingsOf(tx as unknown as typeof db, block.workId, body.parentId))
        .filter((s) => s.id !== id);
      const sortKey = keyAfter(siblings, body.afterId);

      const [row] = await tx
        .update(blocks)
        .set({ parentId: body.parentId, sortKey, updatedAt: new Date() })
        .where(eq(blocks.id, id))
        .returning();
      return row;
    });

    if (!moved) throw notFound("block");
    return { block: moved };
  });

  /**
   * Copy the break the block currently renders into the block itself, so it can
   * be edited on its own. Until this happens the break follows the level, which
   * is what lets a drag between indentations change it.
   */
  app.post("/blocks/:id/break/detach", async (req) => {
    requireUser(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);

    const detached = await db.transaction(async (tx) => {
      const [block] = await tx
        .select({ id: blocks.id, workId: blocks.workId, parentId: blocks.parentId, breakBody: blocks.breakBody })
        .from(blocks)
        .where(eq(blocks.id, id))
        .limit(1);
      if (!block) throw notFound("block");
      if (block.breakBody) throw badRequest("that break is already detached");

      // Depth is the block's distance from the root, and the level bound to that
      // depth is what the break currently comes from.
      const all = await tx
        .select({ id: blocks.id, parentId: blocks.parentId })
        .from(blocks)
        .where(eq(blocks.workId, block.workId));
      const parentOf = new Map(all.map((b) => [b.id, b.parentId]));
      let depth = 0;
      let cursor = block.parentId;
      const guard = new Set<string>();
      while (cursor && !guard.has(cursor)) {
        guard.add(cursor);
        depth += 1;
        cursor = parentOf.get(cursor) ?? null;
      }

      const [level] = await tx
        .select({ breakTemplateId: workLevels.breakTemplateId })
        .from(workLevels)
        .where(and(eq(workLevels.workId, block.workId), eq(workLevels.depth, depth)))
        .limit(1);
      if (!level?.breakTemplateId) throw badRequest("this block's level has no break to edit");

      const [template] = await tx
        .select({ id: templates.id, body: templates.body })
        .from(templates)
        .where(eq(templates.id, level.breakTemplateId))
        .limit(1);
      if (!template) throw notFound("break template");

      const [row] = await tx
        .update(blocks)
        .set({ breakTemplateId: template.id, breakBody: template.body, updatedAt: new Date() })
        .where(eq(blocks.id, id))
        .returning();
      return row;
    });

    if (!detached) throw notFound("block");
    return { block: detached };
  });

  /** Edit a detached break's body. */
  app.patch("/blocks/:id/break", async (req) => {
    requireUser(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z.object({ body: z.object({ nodes: z.array(z.unknown()) }) }).parse(req.body);

    const [current] = await db
      .select({ breakBody: blocks.breakBody })
      .from(blocks)
      .where(eq(blocks.id, id))
      .limit(1);
    if (!current) throw notFound("block");
    if (!current.breakBody) throw badRequest("detach this break before editing it");

    const [updated] = await db
      .update(blocks)
      .set({ breakBody: body.body as never, updatedAt: new Date() })
      .where(eq(blocks.id, id))
      .returning();
    return { block: updated };
  });

  /** Discard the instance and follow the level's template again. */
  app.delete("/blocks/:id/break", async (req) => {
    requireUser(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const [updated] = await db
      .update(blocks)
      .set({ breakTemplateId: null, breakBody: null, updatedAt: new Date() })
      .where(eq(blocks.id, id))
      .returning();
    if (!updated) throw notFound("block");
    return { block: updated };
  });

  /**
   * Copy the block's format body onto the block so it can be edited alone.
   * Until this happens the block follows its template, and editing that
   * template reaches every block using it.
   */
  app.post("/blocks/:id/format/detach", async (req) => {
    requireUser(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);

    const [block] = await db
      .select({
        id: blocks.id,
        formatId: blocks.formatId,
        formatBody: blocks.formatBody,
        formatTypography: blocks.formatTypography,
      })
      .from(blocks)
      .where(eq(blocks.id, id))
      .limit(1);
    if (!block) throw notFound("block");
    if (block.formatBody || block.formatTypography) {
      throw badRequest("that format is already detached");
    }

    const [template] = await db
      .select({ body: templates.body, formatSettings: templates.formatSettings })
      .from(templates)
      .where(eq(templates.id, block.formatId))
      .limit(1);
    if (!template) throw notFound("format template");

    // A body of just the content slot has no arrangement to detach — for that
    // format, "its own" means its own type.
    const nodes = template.body?.nodes ?? [];
    const styleOnly = nodes.length === 1 && (nodes[0] as { type?: string })?.type === "content";

    const [row] = await db
      .update(blocks)
      .set({
        ...(styleOnly
          ? { formatTypography: template.formatSettings?.typography ?? {} }
          : { formatBody: template.body }),
        updatedAt: new Date(),
      })
      .where(eq(blocks.id, id))
      .returning();
    return { block: row };
  });

  app.patch("/blocks/:id/format", async (req) => {
    requireUser(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z
      .object({
        body: z.object({ nodes: z.array(z.unknown()) }).optional(),
        typography: z.record(z.unknown()).nullable().optional(),
      })
      .parse(req.body);

    const [current] = await db
      .select({ formatBody: blocks.formatBody, formatTypography: blocks.formatTypography })
      .from(blocks)
      .where(eq(blocks.id, id))
      .limit(1);
    if (!current) throw notFound("block");
    if (!current.formatBody && !current.formatTypography) {
      throw badRequest("detach this format before editing it");
    }

    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (body.body !== undefined) patch.formatBody = body.body;
    if (body.typography !== undefined) patch.formatTypography = body.typography;

    const [row] = await db.update(blocks).set(patch).where(eq(blocks.id, id)).returning();
    return { block: row };
  });

  app.delete("/blocks/:id/format", async (req) => {
    requireUser(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const [row] = await db
      .update(blocks)
      .set({ formatBody: null, formatTypography: null, updatedAt: new Date() })
      .where(eq(blocks.id, id))
      .returning();
    if (!row) throw notFound("block");
    return { block: row };
  });

  app.delete("/blocks/:id", async (req) => {
    requireUser(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    // parent_id cascades in the schema, so the subtree goes with it — and the
    // prose in it leaves the manuscript, which is cutting and counts as such.
    const [deleted] = await db
      .delete(blocks)
      .where(eq(blocks.id, id))
      .returning({ id: blocks.id, workId: blocks.workId, text: blocks.contentText });
    if (!deleted) throw notFound("block");
    if (deleted.text.trim()) await recordChange(deleted.workId, deleted.text, "");
    return { ok: true };
  });

  app.get("/templates", async (req) => {
    requireUser(req);
    const rows = await db.select().from(templates).orderBy(asc(templates.category), asc(templates.name));
    return { templates: rows };
  });

  /** Recount every block in a work. Cheap insurance while the editor is young. */
  app.post("/works/:workId/recount", async (req) => {
    requireUser(req);
    const { workId } = z.object({ workId: z.string().uuid() }).parse(req.params);
    await db.execute(sql`
      UPDATE blocks
      SET word_count = COALESCE(array_length(regexp_split_to_array(btrim(content_text), '\\s+'), 1), 0)
      WHERE work_id = ${workId} AND btrim(content_text) <> ''
    `);
    await db.execute(sql`
      UPDATE blocks SET word_count = 0 WHERE work_id = ${workId} AND btrim(content_text) = ''
    `);
    return { ok: true };
  });
}
