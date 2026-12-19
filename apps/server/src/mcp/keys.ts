import { randomBytes } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { apiKeys, works } from "@brigid/db";
import { authenticate, requireUser } from "../auth/middleware.js";
import { hashToken } from "../auth/session.js";
import { db } from "../db.js";
import { notFound } from "../lib/errors.js";

export type Access = "read" | "suggest" | "edit";

/** What a key lets its holder do, resolved from the header it came in. */
export interface KeyGrant {
  keyId: string;
  userId: string;
  /** Null: every manuscript. */
  workId: string | null;
  access: Access;
}

/**
 * Recognizably Brigid's, so one pasted into the wrong place is easy to spot and
 * easy to search a config for. The rest is 32 random bytes — the same strength
 * as a session token, and hashed the same way.
 */
const PREFIX = "brigid_";

export function issueToken(): { token: string; prefix: string } {
  const token = PREFIX + randomBytes(32).toString("base64url");
  return { token, prefix: token.slice(0, PREFIX.length + 6) };
}

/** The grant behind a bearer token, or null if no key has it. */
export async function resolveKey(token: string): Promise<KeyGrant | null> {
  if (!token.startsWith(PREFIX)) return null;
  const [row] = await db
    .select({ id: apiKeys.id, userId: apiKeys.userId, workId: apiKeys.workId, access: apiKeys.access })
    .from(apiKeys)
    .where(eq(apiKeys.tokenHash, hashToken(token)))
    .limit(1);
  if (!row) return null;
  // Best effort: a failed timestamp is no reason to refuse a working key.
  void db
    .update(apiKeys)
    .set({ lastUsedAt: new Date() })
    .where(eq(apiKeys.id, row.id))
    .catch(() => undefined);
  return { keyId: row.id, userId: row.userId, workId: row.workId, access: row.access };
}

/** Whether a grant reaches as far as `needed`: edit covers suggest covers read. */
export function allows(grant: KeyGrant, needed: Access): boolean {
  const rank: Record<Access, number> = { read: 0, suggest: 1, edit: 2 };
  return rank[grant.access] >= rank[needed];
}

const createBody = z.object({
  name: z.string().trim().min(1).max(80),
  workId: z.string().uuid().nullable(),
  access: z.enum(["read", "suggest", "edit"]),
});

/** The keys, for the Settings page. Signed in with the session, never with a key. */
export async function apiKeyRoutes(app: FastifyInstance): Promise<void> {
  app.addHook("preHandler", authenticate);

  app.get("/api-keys", async (req) => {
    const userId = requireUser(req);
    const rows = await db
      .select({
        id: apiKeys.id,
        name: apiKeys.name,
        tokenPrefix: apiKeys.tokenPrefix,
        workId: apiKeys.workId,
        workTitle: works.title,
        access: apiKeys.access,
        lastUsedAt: apiKeys.lastUsedAt,
        createdAt: apiKeys.createdAt,
      })
      .from(apiKeys)
      .leftJoin(works, eq(works.id, apiKeys.workId))
      .where(eq(apiKeys.userId, userId))
      .orderBy(desc(apiKeys.createdAt));
    return { keys: rows };
  });

  /** The token is in this answer and nowhere else, ever: only its hash is kept. */
  app.post("/api-keys", async (req, reply) => {
    const userId = requireUser(req);
    const body = createBody.parse(req.body);
    if (body.workId) {
      const [work] = await db.select({ id: works.id }).from(works).where(eq(works.id, body.workId)).limit(1);
      if (!work) throw notFound("work");
    }
    const { token, prefix } = issueToken();
    const [row] = await db
      .insert(apiKeys)
      .values({
        userId,
        name: body.name,
        tokenHash: hashToken(token),
        tokenPrefix: prefix,
        workId: body.workId,
        access: body.access,
      })
      .returning({ id: apiKeys.id });
    reply.status(201);
    return { id: row?.id, token };
  });

  app.delete("/api-keys/:id", async (req) => {
    const userId = requireUser(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const removed = await db
      .delete(apiKeys)
      .where(and(eq(apiKeys.id, id), eq(apiKeys.userId, userId)))
      .returning({ id: apiKeys.id });
    if (!removed[0]) throw notFound("key");
    return { ok: true };
  });
}
