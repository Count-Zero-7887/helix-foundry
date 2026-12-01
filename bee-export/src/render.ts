import type { Conversation } from "./bee.ts";

export const trees = ["transcripts", "summaries"] as const;
export type Tree = (typeof trees)[number];
export type Rendered = { text: string; time: number };

function utc(time: number): string {
  return new Date(time).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function oneLine(text: string): string {
  return text.trim().replace(/(?:\r\n|[\r\n\u2028\u2029])+/g, " ");
}

export function documentPath(tree: Tree, start: number, id: number): string {
  const iso = utc(start);
  return `${tree}/${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.replace(/[:-]/g, "")}-c${id}${tree === "summaries" ? ".summary" : ""}.md`;
}

export function render(c: Conversation) {
  const candidates = c.transcriptions
    .filter((t) => t.utterances.some((u) => u.text.trim()))
    .sort((a, b) => Number(a.realtime) - Number(b.realtime) || a.id - b.id);
  const chosen = candidates[0]?.utterances.filter((u) => u.text.trim()) ?? [];
  const speech = new Set(chosen.map((u) => u.text.trim().toLowerCase()));
  const different = candidates
    .slice(1)
    .some((t) =>
      t.utterances.some(
        (u) => u.text.trim() && !speech.has(u.text.trim().toLowerCase()),
      ),
    );

  // Untimed lines move with the timed line they followed. A leading untimed line stays first.
  const leading: string[] = [];
  const groups: { time: number; lines: string[] }[] = [];
  let noTime = 0;
  for (const u of chosen) {
    const time = u.time === null ? "no time" : utc(u.time).replace("T", " ");
    const line = `[${time}] ${oneLine(u.speaker) || "Unknown speaker"}: ${oneLine(u.text)}`;
    if (u.time === null) {
      noTime++;
      (groups.at(-1)?.lines ?? leading).push(line);
    } else {
      groups.push({ time: u.time, lines: [line] });
    }
  }
  groups.sort((a, b) => a.time - b.time);
  const latest = groups.at(-1)?.time;
  const time = c.end ?? latest ?? c.start;
  const ended =
    c.end !== null
      ? utc(c.end)
      : `not given by Bee. The file's time is ${latest === undefined ? "the start time" : "that of the last timed utterance"}.`;
  const heading = `# Conversation ${c.id}\n\nStarted: ${utc(c.start)}\nEnded: ${ended}\n`;
  const summary = [c.shortSummary?.trim(), c.summary?.trim()].filter(Boolean);
  const files: Record<Tree, Rendered | null> = {
    transcripts: chosen.length
      ? {
          time,
          text:
            heading +
            "Recorded by a wearable microphone and transcribed by a machine. Speaker labels and names can be wrong.\n\n" +
            [...leading, ...groups.flatMap((g) => g.lines)].join("\n") +
            "\n",
        }
      : null,
    summaries: summary.length
      ? {
          time,
          text:
            heading +
            "Summary written by Bee's AI, not by a person.\n\n" +
            summary.join("\n\n") +
            "\n",
        }
      : null,
  };
  return { files, noTime, multiple: candidates.length > 1, different };
}
