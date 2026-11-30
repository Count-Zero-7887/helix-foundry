import { Plus, Trash2 } from "lucide-react";
import { Button } from "../../kit";
import type { ConnectionForm } from "./model";
import {
  hasLocalFilesProblems,
  localFilesProblems,
  type LocalFilesFeedForm,
  type LocalFilesProblems,
  type LocalFilesRoleForm,
} from "./local-files";

// The local_files kind's fields of the connection form: feeds, role rules,
// includeDerived, allowEmpty and the only list. On edit every field but
// allowEmpty is shown and cannot be changed.

type LocalFilesForm = Extract<ConnectionForm, { kind: "local_files" }>;

function emptyRole(): LocalFilesRoleForm {
  return { role: "", match: "", stream: "", derived: false };
}

function emptyFeed(): LocalFilesFeedForm {
  return { name: "", buckets: "1", pdfBuckets: "0", roles: [] };
}

export function LocalFilesFields({
  form,
  editing,
  onChange,
  problems,
}: {
  form: LocalFilesForm;
  editing: boolean;
  onChange: (patch: Partial<LocalFilesForm>) => void;
  // Shown after a failed client check; live when already set.
  problems?: LocalFilesProblems | null;
}) {
  const locked = editing;
  const probs = problems ?? null;
  const setFeeds = (feeds: LocalFilesFeedForm[]) => onChange({ feeds });
  const patchFeed = (i: number, patch: Partial<LocalFilesFeedForm>) =>
    setFeeds(form.feeds.map((f, j) => (j === i ? { ...f, ...patch } : f)));
  const patchRole = (
    fi: number,
    ri: number,
    patch: Partial<LocalFilesRoleForm>,
  ) => {
    const feed = form.feeds[fi]!;
    patchFeed(fi, {
      roles: feed.roles.map((r, j) => (j === ri ? { ...r, ...patch } : r)),
    });
  };
  return (
    <>
      {!editing && (
        <p className="span2 muted small">
          Each feed reads a folder under the install’s sources base, mounted by
          whoever runs it. See the <a href="#local-files-guide">guide above</a>{" "}
          for what is taken and how mounts work.
        </p>
      )}
      {editing && (
        <p className="span2 muted small">
          These settings decide each document’s identity, so a different feed
          list needs a new connector. Only “Allow an empty folder” can change.
        </p>
      )}
      {probs?.streams && (
        <p className="span2 error-text" role="alert">
          {probs.streams}
        </p>
      )}
      <div className="span2 dc-local-feeds">
        <div className="dc-local-feeds-head">
          <strong>Feeds</strong>
          {!locked && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              icon={Plus}
              onClick={() => setFeeds([...form.feeds, emptyFeed()])}
            >
              Add feed
            </Button>
          )}
        </div>
        {form.feeds.map((feed, fi) => (
          <fieldset key={fi} className="dc-local-feed plain-fieldset">
            <legend>Feed {fi + 1}</legend>
            <div className="dc-local-feed-row">
              <label>
                Name
                <input
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="notes"
                  value={feed.name}
                  disabled={locked}
                  aria-invalid={!!probs?.feeds[fi]?.name}
                  onChange={(e) => patchFeed(fi, { name: e.target.value })}
                />
                {probs?.feeds[fi]?.name && (
                  <small className="error-text">{probs.feeds[fi]!.name}</small>
                )}
              </label>
              <label>
                Buckets
                <input
                  autoComplete="off"
                  inputMode="numeric"
                  placeholder="1"
                  value={feed.buckets}
                  disabled={locked}
                  aria-invalid={!!probs?.feeds[fi]?.buckets}
                  onChange={(e) => patchFeed(fi, { buckets: e.target.value })}
                />
                {probs?.feeds[fi]?.buckets && (
                  <small className="error-text">
                    {probs.feeds[fi]!.buckets}
                  </small>
                )}
              </label>
              <label>
                PDF streams
                <input
                  autoComplete="off"
                  inputMode="numeric"
                  placeholder="0"
                  value={feed.pdfBuckets}
                  disabled={locked}
                  aria-invalid={!!probs?.feeds[fi]?.pdfBuckets}
                  onChange={(e) =>
                    patchFeed(fi, { pdfBuckets: e.target.value })
                  }
                />
                {probs?.feeds[fi]?.pdfBuckets && (
                  <small className="error-text">
                    {probs.feeds[fi]!.pdfBuckets}
                  </small>
                )}
              </label>
              {!locked && form.feeds.length > 1 && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  icon={Trash2}
                  aria-label={`Remove feed ${fi + 1}`}
                  onClick={() =>
                    setFeeds(form.feeds.filter((_, j) => j !== fi))
                  }
                />
              )}
            </div>
            <details className="dc-local-roles">
              <summary>Role rules ({feed.roles.length})</summary>
              {feed.roles.map((role, ri) => (
                <div key={ri} className="dc-local-role">
                  <label>
                    Role
                    <input
                      autoComplete="off"
                      spellCheck={false}
                      value={role.role}
                      disabled={locked}
                      aria-invalid={!!probs?.feeds[fi]?.roles[ri]?.role}
                      onChange={(e) =>
                        patchRole(fi, ri, { role: e.target.value })
                      }
                    />
                    {probs?.feeds[fi]?.roles[ri]?.role && (
                      <small className="error-text">
                        {probs.feeds[fi]!.roles[ri]!.role}
                      </small>
                    )}
                  </label>
                  <label>
                    Match
                    <input
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="transcript.md"
                      value={role.match}
                      disabled={locked}
                      aria-invalid={!!probs?.feeds[fi]?.roles[ri]?.match}
                      onChange={(e) =>
                        patchRole(fi, ri, { match: e.target.value })
                      }
                    />
                    {probs?.feeds[fi]?.roles[ri]?.match && (
                      <small className="error-text">
                        {probs.feeds[fi]!.roles[ri]!.match}
                      </small>
                    )}
                  </label>
                  <label>
                    Stream (optional)
                    <input
                      autoComplete="off"
                      spellCheck={false}
                      value={role.stream}
                      disabled={locked}
                      aria-invalid={!!probs?.feeds[fi]?.roles[ri]?.stream}
                      onChange={(e) =>
                        patchRole(fi, ri, { stream: e.target.value })
                      }
                    />
                    {probs?.feeds[fi]?.roles[ri]?.stream && (
                      <small className="error-text">
                        {probs.feeds[fi]!.roles[ri]!.stream}
                      </small>
                    )}
                  </label>
                  <label className="dc-local-switch">
                    <input
                      type="checkbox"
                      checked={role.derived}
                      disabled={locked}
                      onChange={(e) =>
                        patchRole(fi, ri, { derived: e.target.checked })
                      }
                    />
                    Made by a tool
                  </label>
                  {!locked && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      icon={Trash2}
                      aria-label={`Remove rule ${ri + 1}`}
                      onClick={() =>
                        patchFeed(fi, {
                          roles: feed.roles.filter((_, j) => j !== ri),
                        })
                      }
                    />
                  )}
                </div>
              ))}
              {!locked && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  icon={Plus}
                  onClick={() =>
                    patchFeed(fi, { roles: [...feed.roles, emptyRole()] })
                  }
                >
                  Add rule
                </Button>
              )}
            </details>
          </fieldset>
        ))}
      </div>
      <label className="span2 dc-local-switch">
        <input
          type="checkbox"
          checked={form.includeDerived}
          disabled={locked}
          onChange={(e) => onChange({ includeDerived: e.target.checked })}
        />
        <span>
          Include files made by a tool
          <small className="muted">
            When off, a file whose role rule says a tool generated it is left
            out.
          </small>
        </span>
      </label>
      <label className="span2 dc-local-switch">
        <input
          type="checkbox"
          checked={form.allowEmpty}
          onChange={(e) => onChange({ allowEmpty: e.target.checked })}
        />
        <span>
          Allow an empty folder
          <small className="muted">
            An empty feed succeeds only with a file named{" "}
            <code>.foundry-source</code> in that folder.
          </small>
        </span>
      </label>
      <details className="span2 dc-local-only">
        <summary>Only these files (optional)</summary>
        <label>
          One file per line as <code>feed/relative/path</code>. For a small
          trial that reads a few files and nothing else.
          <textarea
            className="hf-mono"
            rows={4}
            spellCheck={false}
            value={form.onlyText}
            disabled={locked}
            aria-invalid={!!probs?.only || !!probs?.onlyLines.some(Boolean)}
            onChange={(e) => onChange({ onlyText: e.target.value })}
          />
        </label>
        {probs?.only && (
          <small className="error-text" role="alert">
            {probs.only}
          </small>
        )}
        {probs?.onlyLines.map(
          (msg, i) =>
            msg && (
              <small key={i} className="error-text" role="alert">
                Line {i + 1}: {msg}
              </small>
            ),
        )}
      </details>
    </>
  );
}

/** Whether the form's local_files fields are ready to test or save. */
export function localFilesReady(form: LocalFilesForm): boolean {
  return !hasLocalFilesProblems(localFilesProblems(form));
}
