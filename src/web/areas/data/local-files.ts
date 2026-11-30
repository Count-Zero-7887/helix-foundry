import type {
  ConnectorConfig,
  LocalFilesConnectorConfig,
  LocalFilesFeed,
  LocalFilesOnly,
  LocalFilesRole,
} from "../../../shared/wfe";

// Pure logic for the local_files connector form: its shape, empty values,
// form ↔ config, the only-list text, field problems that mirror the
// backend's explainLocalSettings / localStreams, and what an edit may send
// (the stored config with only allowEmpty taken from the form).

const FEED_NAME = /^[a-z][a-z0-9_]{0,19}$/;
const STREAM_NAME = /^[a-z][a-z0-9_]{0,10}$/;

export type LocalFilesRoleForm = {
  role: string;
  match: string;
  stream: string;
  derived: boolean;
};

export type LocalFilesFeedForm = {
  name: string;
  buckets: string;
  pdfBuckets: string;
  roles: LocalFilesRoleForm[];
};

/** The local_files fields as typed; every string field stays text. */
export type LocalFilesFormFields = {
  feeds: LocalFilesFeedForm[];
  includeDerived: boolean;
  allowEmpty: boolean;
  // One file per line: feed/relative/path. Blank lines are ignored.
  onlyText: string;
};

export type LocalFilesRoleProblems = {
  role?: string;
  match?: string;
  stream?: string;
};

export type LocalFilesFeedProblems = {
  name?: string;
  buckets?: string;
  pdfBuckets?: string;
  roles: LocalFilesRoleProblems[];
};

export type LocalFilesProblems = {
  feeds: LocalFilesFeedProblems[];
  only?: string;
  onlyLines: (string | undefined)[];
  streams?: string;
};

/**
 * Whether Add data offers local_files: a local install, and the backend
 * listing the kind as available.
 */
export function offersLocalFiles(
  local: boolean,
  kind?: { available?: boolean } | null,
): boolean {
  return local && !!kind && kind.available !== false;
}

export function emptyLocalFilesForm(): LocalFilesFormFields {
  return {
    feeds: [{ name: "", buckets: "1", pdfBuckets: "0", roles: [] }],
    includeDerived: false,
    allowEmpty: false,
    onlyText: "",
  };
}

/** One only entry per non-blank line: feed is everything before the first /. */
export function parseOnlyText(text: string): { feed: string; path: string }[] {
  const out: { feed: string; path: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const slash = trimmed.indexOf("/");
    if (slash < 0) {
      out.push({ feed: trimmed, path: "" });
      continue;
    }
    out.push({
      feed: trimmed.slice(0, slash),
      path: trimmed.slice(slash + 1),
    });
  }
  return out;
}

export function formatOnlyText(only: LocalFilesOnly[] | undefined): string {
  return (only || []).map((o) => `${o.feed}/${o.path}`).join("\n");
}

/**
 * Cleans an only path the way the backend's cleanLocalPath does: refuse a
 * blank, a leading slash, a backslash, or a path that cleans to "." or
 * leaves the feed; otherwise return the cleaned relative path.
 */
export function cleanOnlyPath(
  p: string,
): { ok: true; path: string } | { ok: false } {
  if (!p || p.includes("\\") || p.startsWith("/")) return { ok: false };
  const parts = p.split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return { ok: false };
      out.pop();
      continue;
    }
    out.push(part);
  }
  if (out.length === 0) return { ok: false };
  return { ok: true, path: out.join("/") };
}

function reservedStream(name: string): boolean {
  if (name === "text" || name === "derived" || name === "pdf") return true;
  if (!name.startsWith("text_") || name.length === 5) return false;
  const rest = name.slice(5);
  return rest.length > 0 && /^[0-9]+$/.test(rest);
}

function roleBlank(r: LocalFilesRoleForm): boolean {
  return !r.role.trim() && !r.match.trim() && !r.stream.trim() && !r.derived;
}

/**
 * Final stream names the backend's localStreams would create for this form,
 * used to catch clashes before send. A derived rule's named stream (or the
 * bare derived stream) counts only when includeDerived is on.
 */
export function localFilesFinalStreams(form: LocalFilesFormFields): string[] {
  const names: string[] = [];
  for (const feed of form.feeds) {
    const feedName = feed.name.trim();
    if (!feedName) continue;
    const buckets =
      feed.buckets.trim() === "" ? 1 : Number(feed.buckets.trim());
    const pdfBuckets =
      feed.pdfBuckets.trim() === "" ? 0 : Number(feed.pdfBuckets.trim());
    const named = new Map<string, boolean>();
    const order: string[] = [];
    let bareDerived = false;
    for (const role of feed.roles) {
      if (roleBlank(role)) continue;
      const stream = role.stream.trim();
      if (!stream) {
        if (role.derived) bareDerived = true;
        continue;
      }
      if (named.has(stream)) continue;
      named.set(stream, role.derived);
      order.push(stream);
    }
    for (const stream of order) {
      if (named.get(stream) && !form.includeDerived) continue;
      names.push(`${feedName}_${stream}`);
    }
    if (!Number.isFinite(buckets) || buckets <= 1) {
      names.push(`${feedName}_text`);
    } else {
      for (let b = 1; b <= buckets; b++) names.push(`${feedName}_text_${b}`);
    }
    if (bareDerived && form.includeDerived) names.push(`${feedName}_derived`);
    if (Number.isFinite(pdfBuckets) && pdfBuckets === 1) {
      names.push(`${feedName}_pdf`);
    } else if (Number.isFinite(pdfBuckets) && pdfBuckets >= 2) {
      for (let b = 1; b <= pdfBuckets; b++) names.push(`${feedName}_pdf_${b}`);
    }
  }
  return names;
}

export function formToLocalFilesConfig(
  form: LocalFilesFormFields,
): LocalFilesConnectorConfig {
  const feeds: LocalFilesFeed[] = form.feeds.map((f) => {
    const buckets = f.buckets.trim() === "" ? 1 : Number(f.buckets.trim()) || 1;
    const pdfBuckets =
      f.pdfBuckets.trim() === "" ? 0 : Number(f.pdfBuckets.trim()) || 0;
    const roles: LocalFilesRole[] = f.roles
      .filter((r) => !roleBlank(r))
      .map((r) => {
        const role: LocalFilesRole = {
          role: r.role.trim(),
          match: r.match.trim(),
        };
        const stream = r.stream.trim();
        if (stream) role.stream = stream;
        if (r.derived) role.derived = true;
        return role;
      });
    const feed: LocalFilesFeed = { name: f.name.trim(), buckets };
    if (pdfBuckets !== 0) feed.pdfBuckets = pdfBuckets;
    if (roles.length) feed.roles = roles;
    return feed;
  });
  const only: LocalFilesOnly[] = [];
  for (const item of parseOnlyText(form.onlyText)) {
    if (!item.path) continue;
    const cleaned = cleanOnlyPath(item.path);
    if (!cleaned.ok) continue;
    only.push({ feed: item.feed, path: cleaned.path });
  }
  return {
    feeds,
    includeDerived: form.includeDerived,
    allowEmpty: form.allowEmpty,
    ...(only.length ? { only } : {}),
  };
}

export function localFilesConfigToForm(
  config: LocalFilesConnectorConfig,
): LocalFilesFormFields {
  const feeds = (config.feeds || []).map((f) => ({
    name: f.name || "",
    buckets: String(f.buckets || 1),
    pdfBuckets: String(f.pdfBuckets ?? 0),
    roles: (f.roles || []).map((r) => ({
      role: r.role || "",
      match: r.match || "",
      stream: r.stream || "",
      derived: !!r.derived,
    })),
  }));
  return {
    feeds: feeds.length ? feeds : emptyLocalFilesForm().feeds,
    includeDerived: !!config.includeDerived,
    allowEmpty: !!config.allowEmpty,
    onlyText: formatOnlyText(config.only),
  };
}

/**
 * An edit sends the stored config back with only allowEmpty taken from the
 * form, so every other stored field (including pdfBuckets) stays.
 */
export function localFilesEditConfig(
  stored: ConnectorConfig,
  form: LocalFilesFormFields,
): ConnectorConfig {
  if (!("localFiles" in stored)) {
    return { localFiles: formToLocalFilesConfig(form) };
  }
  return {
    localFiles: {
      ...stored.localFiles,
      allowEmpty: form.allowEmpty,
    },
  };
}

export function hasLocalFilesProblems(p: LocalFilesProblems): boolean {
  if (p.only || p.streams) return true;
  if (p.onlyLines.some(Boolean)) return true;
  for (const feed of p.feeds) {
    if (feed.name || feed.buckets || feed.pdfBuckets) return true;
    for (const role of feed.roles) {
      if (role.role || role.match || role.stream) return true;
    }
  }
  return false;
}

/**
 * Messages beside each field that breaks a rule the backend enforces. A
 * match of "[" is not a problem here: only the backend can judge a
 * path.Match pattern.
 */
export function localFilesProblems(
  form: LocalFilesFormFields,
): LocalFilesProblems {
  const feeds: LocalFilesFeedProblems[] = form.feeds.map((f) => ({
    roles: f.roles.map(() => ({})),
  }));
  const onlyLines: (string | undefined)[] = [];
  const seenFeed = new Map<string, number>();

  for (let i = 0; i < form.feeds.length; i++) {
    const feed = form.feeds[i]!;
    const name = feed.name.trim();
    if (!name) {
      feeds[i]!.name = "Name this feed (lowercase letters, digits and _).";
    } else if (!FEED_NAME.test(name)) {
      feeds[i]!.name =
        "Use a lowercase letter, then up to 19 letters, digits or _.";
    } else if (seenFeed.has(name)) {
      feeds[i]!.name = `Feed “${name}” is already used above.`;
    } else {
      seenFeed.set(name, i);
    }

    const bucketsRaw = feed.buckets.trim();
    const buckets = bucketsRaw === "" ? 1 : Number(bucketsRaw);
    if (
      bucketsRaw !== "" &&
      (!Number.isInteger(buckets) || buckets < 1 || buckets > 8)
    ) {
      feeds[i]!.buckets = "Buckets must be a whole number from 1 to 8.";
    }

    const pdfRaw = feed.pdfBuckets.trim();
    const pdfBuckets = pdfRaw === "" ? 0 : Number(pdfRaw);
    if (
      pdfRaw !== "" &&
      (!Number.isInteger(pdfBuckets) || pdfBuckets < 0 || pdfBuckets > 8)
    ) {
      feeds[i]!.pdfBuckets = "PDF streams must be a whole number from 0 to 8.";
    }

    const streamDerived = new Map<string, boolean>();
    for (let j = 0; j < feed.roles.length; j++) {
      const role = feed.roles[j]!;
      if (roleBlank(role)) continue;
      const roleName = role.role.trim();
      const match = role.match.trim();
      const stream = role.stream.trim();
      if (!roleName || !FEED_NAME.test(roleName)) {
        feeds[i]!.roles[j]!.role =
          "Use a lowercase letter, then up to 19 letters, digits or _.";
      }
      if (!match) {
        feeds[i]!.roles[j]!.match = "Enter a file-name pattern to match.";
      }
      if (stream) {
        if (!STREAM_NAME.test(stream)) {
          feeds[i]!.roles[j]!.stream =
            "Use a lowercase letter, then up to 10 letters, digits or _.";
        } else if (reservedStream(stream)) {
          feeds[i]!.roles[j]!.stream =
            `“${stream}” is reserved; pick another name.`;
        } else if (
          streamDerived.has(stream) &&
          streamDerived.get(stream) !== role.derived
        ) {
          feeds[i]!.roles[j]!.stream =
            "This stream is used by both a tool-made rule and a rule that is not.";
        } else {
          streamDerived.set(stream, role.derived);
        }
      }
    }
  }

  const onlyItems = parseOnlyText(form.onlyText);
  const onlyFeeds = new Set<string>();
  const lineProblems: (string | undefined)[] = [];
  // Align onlyLines with every physical line so the form can show beside it.
  const rawLines = form.onlyText.split(/\r?\n/);
  let itemAt = 0;
  for (let li = 0; li < rawLines.length; li++) {
    const trimmed = rawLines[li]!.trim();
    if (!trimmed) {
      lineProblems[li] = undefined;
      continue;
    }
    const item = onlyItems[itemAt++]!;
    if (!item.path && !trimmed.includes("/")) {
      lineProblems[li] =
        "Write each file as feed/relative/path (a slash after the feed name).";
      continue;
    }
    if (!seenFeed.has(item.feed)) {
      lineProblems[li] =
        `Feed “${item.feed}” is not one of this connector’s feeds.`;
      continue;
    }
    const cleaned = cleanOnlyPath(item.path);
    if (!cleaned.ok) {
      lineProblems[li] =
        "Keep the path inside the feed: no blank, leading slash, backslash, or .. that leaves it.";
      continue;
    }
    onlyFeeds.add(item.feed);
    lineProblems[li] = undefined;
  }
  for (const p of lineProblems) onlyLines.push(p);

  let only: string | undefined;
  if (onlyItems.length > 0 && !lineProblems.some(Boolean)) {
    if (onlyFeeds.size !== seenFeed.size) {
      only =
        "The only list must name every feed on this connector, and no others.";
    }
  }

  let streams: string | undefined;
  const finals = localFilesFinalStreams(form);
  const seenStream = new Set<string>();
  for (const name of finals) {
    if (seenStream.has(name)) {
      streams = `Stream “${name}” would be used by more than one feed.`;
      break;
    }
    seenStream.add(name);
  }

  return { feeds, only, onlyLines, streams };
}
