import { describe, expect, it } from "vitest";
import type { ConnectorConfig } from "@/shared/wfe";
import {
  cleanOnlyPath,
  emptyLocalFilesForm,
  formToLocalFilesConfig,
  hasLocalFilesProblems,
  localFilesConfigToForm,
  localFilesEditConfig,
  localFilesFinalStreams,
  localFilesProblems,
  parseOnlyText,
} from "@/web/areas/data/local-files";
import {
  hasCredential,
  sourceSummary,
  suggestedName,
  toConfig,
  emptyForm,
  formFromConfig,
  offersConnector,
} from "@/web/areas/data/model";
import { connectorLabel } from "@/web/kit/SourceLogo";

// The local_files form's pure logic: shape, convert, problems, edit payload.

const baseForm = () => ({
  ...emptyLocalFilesForm(),
  feeds: [{ name: "notes", buckets: "1", pdfBuckets: "0", roles: [] }],
});

describe("empty form and convert", () => {
  it("refuses an empty form (blank feed name) via problems", () => {
    const form = emptyLocalFilesForm();
    const probs = localFilesProblems(form);
    expect(hasLocalFilesProblems(probs)).toBe(true);
    expect(probs.feeds[0]?.name).toMatch(/name/i);
  });

  it("trims names, fills blank buckets, drops blank rules, omits blank stream", () => {
    const form = {
      ...emptyLocalFilesForm(),
      feeds: [
        {
          name: "  notes  ",
          buckets: "",
          pdfBuckets: "0",
          roles: [
            {
              role: "  transcript  ",
              match: "  transcript.md  ",
              stream: "  ",
              derived: false,
            },
            { role: "", match: "", stream: "", derived: false },
            {
              role: "outline",
              match: "outline.md",
              stream: "made",
              derived: true,
            },
          ],
        },
      ],
      includeDerived: true,
      allowEmpty: true,
    };
    expect(formToLocalFilesConfig(form)).toEqual({
      feeds: [
        {
          name: "notes",
          buckets: 1,
          roles: [
            { role: "transcript", match: "transcript.md" },
            {
              role: "outline",
              match: "outline.md",
              stream: "made",
              derived: true,
            },
          ],
        },
      ],
      includeDerived: true,
      allowEmpty: true,
    });
  });

  it("round-trips config to form to config", () => {
    const config = {
      feeds: [
        {
          name: "notes",
          buckets: 2,
          roles: [
            { role: "transcript", match: "transcript.md", stream: "calls" },
            { role: "outline", match: "outline.md", derived: true },
          ],
        },
        { name: "ideas", buckets: 1 },
      ],
      includeDerived: true,
      allowEmpty: false,
      only: [
        { feed: "notes", path: "sub/idea.txt" },
        { feed: "ideas", path: "a.md" },
      ],
    };
    const form = localFilesConfigToForm(config);
    expect(formToLocalFilesConfig(form)).toEqual(config);
  });
});

describe("only text", () => {
  it("parses three lines with a blank between, keeps path slashes, rejects no slash", () => {
    const text = "notes/sub/idea.txt\n\nideas/a.md\nnotes/b.md";
    expect(parseOnlyText(text)).toEqual([
      { feed: "notes", path: "sub/idea.txt" },
      { feed: "ideas", path: "a.md" },
      { feed: "notes", path: "b.md" },
    ]);
    const probs = localFilesProblems({
      ...baseForm(),
      feeds: [
        { name: "notes", buckets: "1", pdfBuckets: "0", roles: [] },
        { name: "ideas", buckets: "1", pdfBuckets: "0", roles: [] },
      ],
      onlyText: "noslash",
    });
    expect(probs.onlyLines.some((m) => m && /slash/i.test(m))).toBe(true);
  });

  it("cleans sub/../note.md to note.md and accepts it", () => {
    expect(cleanOnlyPath("sub/../note.md")).toEqual({
      ok: true,
      path: "note.md",
    });
    const form = {
      ...baseForm(),
      onlyText: "notes/sub/../note.md",
    };
    expect(hasLocalFilesProblems(localFilesProblems(form))).toBe(false);
    expect(formToLocalFilesConfig(form).only).toEqual([
      { feed: "notes", path: "note.md" },
    ]);
  });
});

describe("problems", () => {
  it.each([
    [
      "capital feed",
      { name: "Notes", buckets: "1", pdfBuckets: "0", roles: [] },
      /letter/i,
    ],
    [
      "duplicate feed",
      [
        { name: "notes", buckets: "1", pdfBuckets: "0", roles: [] },
        { name: "notes", buckets: "1", pdfBuckets: "0", roles: [] },
      ],
      /already used/i,
    ],
    [
      "buckets 0",
      { name: "notes", buckets: "0", pdfBuckets: "0", roles: [] },
      /1 to 8/i,
    ],
    [
      "buckets 9",
      { name: "notes", buckets: "9", pdfBuckets: "0", roles: [] },
      /1 to 8/i,
    ],
  ])("%s", (_label, feeds, re) => {
    const form = {
      ...emptyLocalFilesForm(),
      feeds: Array.isArray(feeds) ? feeds : [feeds],
    };
    const probs = localFilesProblems(form);
    expect(
      probs.feeds.some((f) => [f.name, f.buckets].some((m) => m && re.test(m))),
    ).toBe(true);
  });

  it("flags a bad role name and a blank match", () => {
    const form = {
      ...baseForm(),
      feeds: [
        {
          name: "notes",
          buckets: "1",
          pdfBuckets: "0",
          roles: [
            { role: "Bad", match: "x.md", stream: "", derived: false },
            { role: "ok", match: "", stream: "", derived: false },
          ],
        },
      ],
    };
    const probs = localFilesProblems(form);
    expect(probs.feeds[0]!.roles[0]!.role).toMatch(/letter/i);
    expect(probs.feeds[0]!.roles[1]!.match).toMatch(/pattern|match/i);
  });

  it.each(["text", "derived", "pdf", "text_2"])(
    "flags reserved stream %s",
    (stream) => {
      const form = {
        ...baseForm(),
        feeds: [
          {
            name: "notes",
            buckets: "1",
            pdfBuckets: "0",
            roles: [
              {
                role: "r",
                match: "a.md",
                stream,
                derived: false,
              },
            ],
          },
        ],
      };
      expect(localFilesProblems(form).feeds[0]!.roles[0]!.stream).toMatch(
        /reserved/i,
      );
    },
  );

  it("flags a bad stream name", () => {
    const form = {
      ...baseForm(),
      feeds: [
        {
          name: "notes",
          buckets: "1",
          pdfBuckets: "0",
          roles: [{ role: "r", match: "a.md", stream: "BAD", derived: false }],
        },
      ],
    };
    expect(localFilesProblems(form).feeds[0]!.roles[0]!.stream).toMatch(
      /letter/i,
    );
  });

  it("flags a stream used by derived and plain rules in one feed", () => {
    const form = {
      ...baseForm(),
      feeds: [
        {
          name: "notes",
          buckets: "1",
          pdfBuckets: "0",
          roles: [
            { role: "a", match: "a.md", stream: "calls", derived: false },
            { role: "b", match: "b.md", stream: "calls", derived: true },
          ],
        },
      ],
    };
    expect(localFilesProblems(form).feeds[0]!.roles[1]!.stream).toMatch(
      /both/i,
    );
  });

  it("flags a final stream clash across feeds", () => {
    const form = {
      ...emptyLocalFilesForm(),
      feeds: [
        { name: "notes_calls", buckets: "1", pdfBuckets: "0", roles: [] },
        {
          name: "notes",
          buckets: "1",
          pdfBuckets: "0",
          roles: [
            {
              role: "r",
              match: "a.md",
              stream: "calls_text",
              derived: false,
            },
          ],
        },
      ],
    };
    expect(localFilesProblems(form).streams).toMatch(/notes_calls_text/);
  });

  it("flags only for a missing feed and for a left-out feed", () => {
    const missing = localFilesProblems({
      ...baseForm(),
      onlyText: "other/a.md",
    });
    expect(missing.onlyLines.some(Boolean)).toBe(true);

    const leftOut = localFilesProblems({
      ...emptyLocalFilesForm(),
      feeds: [
        { name: "notes", buckets: "1", pdfBuckets: "0", roles: [] },
        { name: "ideas", buckets: "1", pdfBuckets: "0", roles: [] },
      ],
      onlyText: "notes/a.md",
    });
    expect(leftOut.only).toMatch(/every feed/i);
  });

  it.each([
    ["", "blank"],
    ["/abs.md", "slash"],
    ["sub\\a.md", "backslash"],
    ["sub/..", "dot"],
    ["../note.md", "parent"],
    ["sub/../../note.md", "escape"],
  ])("refuses only path %j", (path) => {
    const form = {
      ...baseForm(),
      onlyText: `notes/${path}`,
    };
    // Blank path after feed/ is written as notes/ with empty path — parse as notes + ""
    const probs = localFilesProblems(
      path === "" ? { ...baseForm(), onlyText: "notes/" } : form,
    );
    expect(probs.onlyLines.some(Boolean) || hasLocalFilesProblems(probs)).toBe(
      true,
    );
  });
});

describe("not problems", () => {
  it("allows the same stream name on two feeds", () => {
    const form = {
      ...emptyLocalFilesForm(),
      feeds: [
        {
          name: "notes",
          buckets: "1",
          pdfBuckets: "0",
          roles: [
            { role: "r", match: "a.md", stream: "calls", derived: false },
          ],
        },
        {
          name: "ideas",
          buckets: "1",
          pdfBuckets: "0",
          roles: [
            { role: "r", match: "a.md", stream: "calls", derived: false },
          ],
        },
      ],
    };
    expect(hasLocalFilesProblems(localFilesProblems(form))).toBe(false);
  });

  it("does not judge a match of [", () => {
    const form = {
      ...baseForm(),
      feeds: [
        {
          name: "notes",
          buckets: "1",
          pdfBuckets: "0",
          roles: [{ role: "r", match: "[", stream: "", derived: false }],
        },
      ],
    };
    expect(localFilesProblems(form).feeds[0]!.roles[0]!.match).toBeUndefined();
  });
});

describe("derived switch and clash", () => {
  it("clashes only when includeDerived is on", () => {
    const feeds = [
      {
        name: "a",
        buckets: "1",
        pdfBuckets: "0",
        roles: [{ role: "r", match: "x.md", stream: "b_text", derived: true }],
      },
      { name: "a_b", buckets: "1", pdfBuckets: "0", roles: [] },
    ];
    const off = localFilesProblems({
      ...emptyLocalFilesForm(),
      feeds,
      includeDerived: false,
    });
    expect(off.streams).toBeUndefined();
    // Feed a_b still produces a_b_text; the derived rule on feed a does not
    // until includeDerived is on, when the two clash.
    expect(
      localFilesFinalStreams({
        ...emptyLocalFilesForm(),
        feeds,
        includeDerived: false,
      }),
    ).toContain("a_b_text");
    const on = localFilesProblems({
      ...emptyLocalFilesForm(),
      feeds,
      includeDerived: true,
    });
    expect(on.streams).toMatch(/a_b_text/);
  });
});

describe("pdf buckets", () => {
  it("sends pdfBuckets 2 and lists both PDF final streams", () => {
    const form = {
      ...emptyLocalFilesForm(),
      feeds: [
        {
          name: "notes",
          buckets: "1",
          pdfBuckets: "2",
          roles: [] as {
            role: string;
            match: string;
            stream: string;
            derived: boolean;
          }[],
        },
      ],
    };
    expect(formToLocalFilesConfig(form).feeds?.[0]?.pdfBuckets).toBe(2);
    expect(localFilesFinalStreams(form)).toEqual([
      "notes_text",
      "notes_pdf_1",
      "notes_pdf_2",
    ]);
  });

  it("keeps pdfBuckets on an allowEmpty-only edit", () => {
    const stored = {
      localFiles: {
        feeds: [{ name: "notes", buckets: 1, pdfBuckets: 2 }],
        includeDerived: false,
        allowEmpty: false,
      },
    } as ConnectorConfig;
    const form = {
      ...emptyLocalFilesForm(),
      feeds: [
        {
          name: "notes",
          buckets: "1",
          pdfBuckets: "2",
          roles: [],
        },
      ],
      allowEmpty: true,
    };
    const sent = localFilesEditConfig(stored, form) as {
      localFiles: { allowEmpty: boolean; feeds: { pdfBuckets?: number }[] };
    };
    expect(sent.localFiles.allowEmpty).toBe(true);
    expect(sent.localFiles.feeds[0]!.pdfBuckets).toBe(2);
  });

  it("flags pdfBuckets out of range and a pdf_1 clash when pdfBuckets is 2", () => {
    const low = localFilesProblems({
      ...emptyLocalFilesForm(),
      feeds: [{ name: "notes", buckets: "1", pdfBuckets: "-1", roles: [] }],
    });
    expect(low.feeds[0]?.pdfBuckets).toMatch(/0 to 8/i);
    const high = localFilesProblems({
      ...emptyLocalFilesForm(),
      feeds: [{ name: "notes", buckets: "1", pdfBuckets: "9", roles: [] }],
    });
    expect(high.feeds[0]?.pdfBuckets).toMatch(/0 to 8/i);
    const clash = localFilesProblems({
      ...emptyLocalFilesForm(),
      feeds: [
        {
          name: "notes",
          buckets: "1",
          pdfBuckets: "2",
          roles: [
            {
              role: "extra",
              match: "x.md",
              stream: "pdf_1",
              derived: false,
            },
          ],
        },
      ],
    });
    expect(clash.streams).toMatch(/notes_pdf_1/);
  });
});

describe("edit config", () => {
  it("sends the stored config with only allowEmpty changed, keeping pdfBuckets", () => {
    const stored = {
      localFiles: {
        feeds: [
          {
            name: "notes",
            buckets: 2,
            roles: [{ role: "r", match: "a.md" }],
            pdfBuckets: 2,
          },
        ],
        includeDerived: true,
        allowEmpty: false,
        only: [{ feed: "notes", path: "a.md" }],
      },
    } as unknown as ConnectorConfig;
    const form = {
      ...emptyLocalFilesForm(),
      feeds: [
        {
          name: "changed",
          buckets: "1",
          pdfBuckets: "0",
          roles: [{ role: "other", match: "b.md", stream: "", derived: false }],
        },
      ],
      allowEmpty: true,
      includeDerived: false,
    };
    const sent = localFilesEditConfig(stored, form) as {
      localFiles: {
        allowEmpty: boolean;
        includeDerived: boolean;
        feeds: { name: string; pdfBuckets?: number }[];
      };
    };
    expect(sent.localFiles.allowEmpty).toBe(true);
    expect(sent.localFiles.includeDerived).toBe(true);
    expect(sent.localFiles.feeds[0]!.name).toBe("notes");
    expect(sent.localFiles.feeds[0]!.pdfBuckets).toBe(2);
  });
});

describe("wiring", () => {
  it("summarises one, two and three feeds", () => {
    const one = {
      id: "c1",
      kind: "local_files",
      config: { localFiles: { feeds: [{ name: "notes", buckets: 1 }] } },
    };
    const two = {
      ...one,
      config: {
        localFiles: {
          feeds: [
            { name: "notes", buckets: 1 },
            { name: "ideas", buckets: 1 },
          ],
        },
      },
    };
    const three = {
      ...one,
      config: {
        localFiles: {
          feeds: [
            { name: "a", buckets: 1 },
            { name: "b", buckets: 1 },
            { name: "c", buckets: 1 },
          ],
        },
      },
    };
    expect(sourceSummary(one as never)).toBe("notes");
    expect(sourceSummary(two as never)).toBe("notes, ideas");
    expect(sourceSummary(three as never)).toBe("3 feeds");
  });

  it("never asks for a credential", () => {
    const create = emptyForm("local_files");
    const edit = formFromConfig("local_files", {
      localFiles: {
        feeds: [{ name: "notes", buckets: 1 }],
        allowEmpty: true,
      },
    });
    expect(hasCredential(create)).toBe(true);
    expect(hasCredential(edit)).toBe(true);
    expect(create.kind).toBe("local_files");
    expect(toConfig(create)).toEqual({
      localFiles: formToLocalFilesConfig(
        create.kind === "local_files" ? create : emptyLocalFilesForm(),
      ),
    });
  });

  it("names the kind Local files", () => {
    expect(connectorLabel("local_files")).toBe("Local files");
    expect(suggestedName(emptyForm("local_files"))).toBe("Local files");
  });

  it("is offered only on a local install when the kind is available", () => {
    expect(offersConnector("local_files", false, { available: true })).toBe(
      false,
    );
    expect(offersConnector("local_files", true, null)).toBe(false);
    expect(offersConnector("local_files", true, { available: false })).toBe(
      false,
    );
    expect(offersConnector("local_files", true, { available: true })).toBe(
      true,
    );
    expect(offersConnector("local_files", true, {})).toBe(true);
  });
});
