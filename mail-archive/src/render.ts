type Part = "authored" | "quoted" | "uncertain";
type Element = {
  tag: string;
  part: Part;
  children: Array<Element | string>;
  href?: string;
};
const labels = {
  authored: "Authored text:",
  quoted: "Quoted text, not written by the sender:",
  uncertain: "Uncertain text, which may be an earlier message:",
};
const blocks = new Set(
  "address article aside br div dl dt dd footer h1 h2 h3 h4 h5 h6 header hr li ol p pre section ul".split(
    " ",
  ),
);
const voidTags = new Set(
  "area base br col embed hr img input link meta param source track wbr".split(
    " ",
  ),
);
const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  copy: "©",
  reg: "®",
  pound: "£",
  euro: "€",
  yen: "¥",
  rsquo: "’",
  lsquo: "‘",
  ldquo: "“",
  rdquo: "”",
};
function decode(s: string) {
  return s.replace(
    /&(#x[\da-f]+|#\d+|[a-z][a-z0-9]+);/gi,
    (original, key: string) => {
      if (!key.startsWith("#"))
        return Object.hasOwn(entities, key) ? entities[key]! : original;
      const n =
        key[1]?.toLowerCase() === "x"
          ? parseInt(key.slice(2), 16)
          : Number(key.slice(1));
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff)
        ? String.fromCodePoint(n)
        : "�";
    },
  );
}
function htmlTree(html: string): Element {
  const root: Element = { tag: "root", part: "authored", children: [] };
  const stack = [root];
  let quotedTail = false;
  const tokens =
    /<!--[\s\S]*?(?:-->|$)|<(script|style)\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?(?:<\/\1\s*>|$)|<![^>]*>|<\/?[a-z][\w:-]*(?:[^'"<>]|"[^"]*"|'[^']*')*>|[^<]+|</gi;
  for (const match of html.matchAll(tokens)) {
    const token = match[0];
    if (match[1] || token.startsWith("<!")) continue;
    const name = /^<(\/?)(([a-z])[\w:-]*)/i.exec(token);
    let parent = stack[stack.length - 1]!;
    if (!name) {
      const text = decode(token);
      if (quotedTail && parent.part !== "quoted")
        parent.children.push({ tag: "span", part: "quoted", children: [text] });
      else parent.children.push(text);
      continue;
    }
    const tag = name[2]!.toLowerCase();
    if (name[1]) {
      const index = stack.findLastIndex((el) => el.tag === tag);
      if (index > 0) stack.length = index;
      continue;
    }
    // Mail clients often omit closing table cells and rows.
    if (tag === "tr" || tag === "td" || tag === "th") {
      const floor = stack.findLastIndex((el) => el.tag === "table");
      const previous = stack.findLastIndex((el) =>
        tag === "tr" ? el.tag === "tr" : ["td", "th"].includes(el.tag),
      );
      if (previous > floor && previous > 0) stack.length = previous;
      parent = stack[stack.length - 1]!;
    }
    const attrs = new Map<string, string>();
    for (const a of token
      .slice(name[0].length)
      .matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g))
      attrs.set(a[1]!.toLowerCase(), decode(a[2] ?? a[3] ?? a[4] ?? ""));
    if (
      attrs.get("id") === "divRplyFwdMsg" ||
      attrs.get("class")?.split(/\s+/).includes("gmail_quote")
    )
      quotedTail = true;
    const part = quotedTail || tag === "blockquote" ? "quoted" : parent.part;
    const el: Element = { tag, part, children: [], href: attrs.get("href") };
    parent.children.push(el);
    if (!voidTags.has(tag) && !token.endsWith("/>")) stack.push(el);
  }
  return root;
}
function renderHtml(root: Element, part: Part): string[] {
  const lines: string[] = [];
  let pending = "";
  const clean = (s: string) => s.replace(/\s+/g, " ").trim();
  function flush() {
    const s = clean(pending);
    if (s) lines.push(s);
    pending = "";
  }
  function cellText(el: Element, nested: Element[]): string {
    let s = "";
    for (const child of el.children) {
      if (typeof child === "string") {
        if (el.part === part) s += child;
      } else if (child.tag === "table") nested.push(child);
      else
        s +=
          (blocks.has(child.tag) ? " " : "") +
          cellText(child, nested) +
          (blocks.has(child.tag) ? " " : "");
    }
    if (el.tag === "a" && el.href && el.part === part)
      s += " [" + el.href + "]";
    return s;
  }
  function visit(el: Element) {
    if (el.tag === "tr") {
      flush();
      const nested: Element[] = [];
      const cells = el.children.filter(
        (c): c is Element =>
          typeof c !== "string" && (c.tag === "th" || c.tag === "td"),
      );
      const values = cells.map((c) => clean(cellText(c, nested)));
      if (values.some(Boolean)) lines.push(values.join(" | "));
      nested.forEach(visit);
      return;
    }
    const block =
      blocks.has(el.tag) || el.tag === "table" || el.tag === "blockquote";
    if (block) flush();
    for (const child of el.children) {
      if (typeof child === "string") {
        if (el.part === part) pending += child;
      } else visit(child);
    }
    if (el.tag === "a" && el.href && el.part === part)
      pending += " [" + el.href + "]";
    if (block) flush();
  }
  visit(root);
  flush();
  return lines;
}
export function renderBody(type: "html" | "text", body: string): string {
  const parts: Record<Part, string[]> = {
    authored: [],
    quoted: [],
    uncertain: [],
  };
  if (type === "html") {
    const root = htmlTree(body);
    for (const part of Object.keys(parts) as Part[])
      parts[part] = renderHtml(root, part);
  } else {
    const lines = body.split(/\r\n?|\n/);
    let uncertain = false;
    for (const [i, line] of lines.entries()) {
      if (
        line.trim() === "-----Original Message-----" ||
        (/^From:/i.test(line) && /^Sent:/i.test(lines[i + 1] ?? ""))
      )
        uncertain = true;
      const part = uncertain
        ? "uncertain"
        : line.startsWith(">")
          ? "quoted"
          : "authored";
      if (line.trim()) parts[part].push(line.trim());
    }
  }
  return (Object.keys(parts) as Part[])
    .filter((k) => parts[k].length)
    .map((k) => labels[k] + "\n" + parts[k].join("\n") + "\n")
    .join("\n");
}
