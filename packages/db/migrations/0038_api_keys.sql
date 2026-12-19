-- Keys for reaching a manuscript from outside the browser.
--
-- The MCP endpoint lets an assistant read a manuscript in conversation and edit
-- it or suggest changes. It cannot carry the session cookie, so it carries one
-- of these instead. Only the hash is stored, as with sessions: a database dump
-- does not hand over working keys. The first few characters are kept in the
-- clear so the writer can tell their keys apart in the list.
--
-- A key reaches every manuscript, or one (work_id). It is allowed to read, to
-- read and suggest, or to edit outright: a suggestion changes nothing until the
-- writer accepts it, so a key that may only suggest can be handed out freely.

CREATE TABLE api_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  token_hash   text NOT NULL UNIQUE,
  token_prefix text NOT NULL,
  work_id      uuid REFERENCES works(id) ON DELETE CASCADE,
  access       text NOT NULL CHECK (access IN ('read', 'suggest', 'edit')),
  last_used_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
