import { useState } from "react";
import type { FormEvent } from "react";
import { ApiError, api } from "../api.js";
import type { Work } from "../api.js";

/**
 * Title, subtitle and author, after the fact.
 *
 * The title page reads these straight from the work, so saving here is the
 * whole change: the page, the header and the library card all follow.
 */
export function WorkDetailsModal({
  work,
  onClose,
  onSaved,
}: {
  work: Work;
  onClose: () => void;
  onSaved: (work: Work) => void;
}) {
  const [title, setTitle] = useState(work.title);
  const [subtitle, setSubtitle] = useState(work.subtitle ?? "");
  const [first, setFirst] = useState(work.authorFirstName ?? "");
  const [last, setLast] = useState(work.authorLastName ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const { work: updated } = await api.updateWork(work.id, {
        title: title.trim(),
        subtitle: subtitle.trim() || null,
        authorFirstName: first.trim() || null,
        authorLastName: last.trim() || null,
      });
      onSaved(updated);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "could not save the details");
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose} role="presentation">
      <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={onSubmit}>
        <h2 className="card-title">Title and author</h2>
        <p className="card-subtitle">The title page follows whatever you set here.</p>

        {error ? <div className="alert error">{error}</div> : null}

        <div className="field">
          <label className="field-label" htmlFor="details-title">
            Title
          </label>
          <input
            id="details-title"
            type="text"
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            required
          />
        </div>

        <div className="field">
          <label className="field-label" htmlFor="details-subtitle">
            Subtitle
          </label>
          <input
            id="details-subtitle"
            type="text"
            value={subtitle}
            onChange={(e) => setSubtitle(e.target.value)}
          />
        </div>

        <div className="row">
          <div className="field">
            <label className="field-label" htmlFor="details-first">
              Author first name
            </label>
            <input
              id="details-first"
              type="text"
              value={first}
              onChange={(e) => setFirst(e.target.value)}
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="details-last">
              Author last name
            </label>
            <input
              id="details-last"
              type="text"
              value={last}
              onChange={(e) => setLast(e.target.value)}
            />
          </div>
        </div>

        <div className="modal-actions">
          <button className="btn secondary" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn" type="submit" disabled={busy || !title.trim()}>
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </div>
  );
}
