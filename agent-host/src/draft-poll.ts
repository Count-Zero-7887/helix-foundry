import { setTimeout as delay } from "node:timers/promises";
import { FoundryError, type Foundry } from "./foundry.ts";
import type { DraftRequest, DraftResult } from "./draft-message.ts";

type Transport = Pick<Foundry, "claimDraft" | "activeDraft" | "finishDraft">;
type Inference = (
  request: DraftRequest,
  signal: AbortSignal,
  ask: boolean,
) => Promise<DraftResult>;
const bounded = (signal: AbortSignal) =>
  AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
const sleep = (ms: number, signal: AbortSignal) =>
  delay(ms, undefined, { signal }).catch(() => {});

// A separate slot keeps generation responsive while Founder long-polls or runs.
// Failure to verify continued ownership stops inference, even during an outage.
export async function serveDrafts(
  foundry: Transport,
  infer: Inference,
  stop: AbortSignal,
  interval = 1000,
  heartbeat = 5000,
) {
  while (!stop.aborted) {
    let retryMs = interval;
    try {
      const job = await foundry.claimDraft(bounded(stop));
      if (job) {
        const cancel = new AbortController();
        const signal = AbortSignal.any([
          stop,
          cancel.signal,
          AbortSignal.timeout(300_000),
        ]);
        const watch = async () => {
          while (!signal.aborted) {
            await sleep(heartbeat, signal);
            if (signal.aborted) break;
            await foundry.activeDraft(job.job_id, bounded(signal));
          }
        };
        const watching = watch().catch(() => cancel.abort());
        try {
          await foundry.activeDraft(job.job_id, bounded(signal));
          const result = await infer(
            job.request,
            signal,
            job.ask === true,
          ).catch((): DraftResult => ({ error: "failed" }));
          if (!signal.aborted)
            await foundry.finishDraft(job.job_id, result, bounded(signal));
        } finally {
          cancel.abort();
          await watching;
        }
      }
    } catch (e) {
      // Old backends have no draft endpoint. Founder keeps serving normally.
      if (e instanceof FoundryError && e.status === 404) retryMs = 30_000;
    }
    await sleep(retryMs, stop);
  }
}
