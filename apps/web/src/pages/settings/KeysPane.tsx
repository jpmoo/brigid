import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { Copy, KeyRound, Trash2 } from "lucide-react";
import { ApiError, api } from "../../api.js";
import type { ApiKey, ApiKeyAccess, Work } from "../../api.js";
import { apiUrl } from "../../base.js";
import { useDialogs } from "../../components/Dialogs.js";

const ACCESS: { value: ApiKeyAccess; label: string; hint: string }[] = [
  { value: "suggest", label: "Read and suggest", hint: "changes wait for you to accept or reject them" },
  { value: "read", label: "Read only", hint: "nothing can be changed" },
  { value: "edit", label: "Read, suggest and edit", hint: "can also change the text outright" },
];

const accessLabel = (a: ApiKeyAccess) => ACCESS.find((x) => x.value === a)?.label ?? a;

/**
 * Keys for working on a manuscript from a conversation.
 *
 * Brigid answers MCP at one address; an assistant connected with a key can read
 * a manuscript and, if the key allows, suggest changes or make them. A key that
 * may only suggest is the safe default: a suggestion is a proposal in the margin,
 * and nothing in the book moves until it is accepted here.
 *
 * The key is shown once, when made. Only a hash of it is kept, so a lost key is
 * revoked and replaced rather than looked up.
 */
export function KeysPane() {
  const dialogs = useDialogs();
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [works, setWorks] = useState<Work[]>([]);
  const [name, setName] = useState("");
  const [workId, setWorkId] = useState<string>("");
  const [access, setAccess] = useState<ApiKeyAccess>("suggest");
  const [made, setMade] = useState<{ name: string; token: string } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    const [{ keys: rows }, { works: ws }] = await Promise.all([api.listApiKeys(), api.listWorks()]);
    setKeys(rows);
    setWorks(ws);
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const endpoint = `${window.location.origin}${apiUrl("/mcp")}`;

  async function create(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) return;
    setError(null);
    setBusy(true);
    try {
      const { token } = await api.createApiKey({ name: name.trim(), workId: workId || null, access });
      setMade({ name: name.trim(), token });
      setName("");
      await reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not make the key.");
    } finally {
      setBusy(false);
    }
  }

  async function revoke(key: ApiKey) {
    const ok = await dialogs.confirm({
      title: "Revoke key",
      message: `Anything using “${key.name}” will lose access to Brigid straight away.`,
      confirmLabel: "Revoke",
      danger: true,
    });
    if (!ok) return;
    await api.deleteApiKey(key.id);
    setKeys((current) => current.filter((k) => k.id !== key.id));
  }

  async function copy(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      window.setTimeout(() => setCopied((c) => (c === label ? null : c)), 1600);
    } catch {
      /* A browser that won't copy over plain HTTP still shows the text to select. */
    }
  }

  return (
    <div className="tpl-detail">
      <h4 className="tpl-section">Conversation access</h4>
      <p className="tpl-note">
        Connect an assistant such as Claude to Brigid, and it can read a manuscript with you, suggest
        changes for you to accept or reject, or — if you allow it — edit the text directly. It reaches
        Brigid through MCP at this address:
      </p>
      <div className="key-copy">
        <code>{endpoint}</code>
        <button className="btn ghost" type="button" onClick={() => void copy("endpoint", endpoint)}>
          <Copy size={14} />
          {copied === "endpoint" ? "Copied" : "Copy"}
        </button>
      </div>

      {made ? (
        <div className="alert ok key-made">
          <p>
            <strong>{made.name}</strong> is ready. Copy it now: Brigid keeps only a scrambled copy and
            can’t show it again.
          </p>
          <div className="key-copy">
            <code>{made.token}</code>
            <button className="btn ghost" type="button" onClick={() => void copy("token", made.token)}>
              <Copy size={14} />
              {copied === "token" ? "Copied" : "Copy key"}
            </button>
          </div>
          <p>
            Send it as <code>Authorization: Bearer …</code>. For an app that can’t send a header (such as a
            custom connector in Claude), use this address instead, which carries the key in it:
          </p>
          <div className="key-copy">
            <code>{`${endpoint}/${made.token}`}</code>
            <button
              className="btn ghost"
              type="button"
              onClick={() => void copy("url", `${endpoint}/${made.token}`)}
            >
              <Copy size={14} />
              {copied === "url" ? "Copied" : "Copy address"}
            </button>
          </div>
          <button className="btn secondary" type="button" onClick={() => setMade(null)}>
            Done
          </button>
        </div>
      ) : null}

      <h4 className="tpl-section">New key</h4>
      <form className="stack" onSubmit={(e) => void create(e)}>
        <div className="row">
          <div className="field">
            <label className="field-label" htmlFor="keyName">
              Name
            </label>
            <input
              id="keyName"
              type="text"
              value={name}
              maxLength={80}
              onChange={(e) => setName(e.target.value)}
              placeholder="Claude on my laptop"
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="keyWork">
              Manuscript
            </label>
            <select id="keyWork" value={workId} onChange={(e) => setWorkId(e.target.value)}>
              <option value="">Every manuscript</option>
              {works.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.title}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="field">
          <span className="field-label">What it may do</span>
          {ACCESS.map((a) => (
            <label className="check" key={a.value}>
              <input
                type="radio"
                name="keyAccess"
                checked={access === a.value}
                onChange={() => setAccess(a.value)}
              />
              <span>
                {a.label} <em>&mdash; {a.hint}</em>
              </span>
            </label>
          ))}
        </div>
        {error ? <div className="alert error">{error}</div> : null}
        <div>
          <button className="btn" type="submit" disabled={busy || !name.trim()}>
            <KeyRound size={15} />
            {busy ? "Making…" : "Make key"}
          </button>
        </div>
      </form>

      <h4 className="tpl-section">Keys</h4>
      {keys.length === 0 ? (
        <p className="tpl-empty">No keys yet.</p>
      ) : (
        <ul className="key-list">
          {keys.map((k) => (
            <li key={k.id}>
              <div>
                <div className="key-name">{k.name}</div>
                <div className="key-meta">
                  <code>{k.tokenPrefix}…</code> · {k.workTitle ?? "every manuscript"} · {accessLabel(k.access)} ·{" "}
                  {k.lastUsedAt ? `last used ${new Date(k.lastUsedAt).toLocaleDateString()}` : "never used"}
                </div>
              </div>
              <button
                className="btn ghost"
                type="button"
                title={`Revoke ${k.name}`}
                aria-label={`Revoke ${k.name}`}
                onClick={() => void revoke(k)}
              >
                <Trash2 size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
