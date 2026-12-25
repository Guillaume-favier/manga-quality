import os from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { errorMessage } from "./archive.ts";
import { getArchiveCodecs, getArchives, saveQuality } from "./db.ts";
import { METRIC_VERSION } from "./quality-rules.ts";
import { makeFailedQuality, type ScoreTask } from "./scoring.ts";
import type { VersionQuality } from "./types.ts";

export interface ScoreSummary {
  totalArchives: number;
  candidates: number;
  scored: number;
  failed: number;
  skipped: number;
  durationMs: number;
}

export interface ScoreOptions {
  workers?: number;
  force?: boolean;
  maxSamples?: number;
  archiveIds?: Set<number>;
  metricVersion?: string;
  log?: (message: string) => void;
}

interface WorkerReply {
  ok: boolean;
  archiveId: number;
  result?: VersionQuality;
  error?: string;
}

function runWorker(task: ScoreTask): Promise<WorkerReply> {
  return new Promise((resolve) => {
    // An explicit empty execArgv avoids inheriting test-runner or harness flags
    // that Node rejects in a Worker. TypeScript runs natively in Node >= 26.
    const worker = new Worker(new URL("./score-worker.ts", import.meta.url), { workerData: task, execArgv: [] });
    let settled = false;
    const finish = (reply: WorkerReply) => {
      if (settled) return;
      settled = true;
      resolve(reply);
    };
    worker.once("message", (msg: WorkerReply) => finish(msg));
    worker.once("error", (err) => finish({ ok: false, archiveId: task.archiveId, error: errorMessage(err) }));
    worker.once("exit", (code) => {
      if (code !== 0) finish({ ok: false, archiveId: task.archiveId, error: `worker exited with code ${code}` });
    });
  });
}

export async function scoreLibrary(db: DatabaseSync, options: ScoreOptions = {}): Promise<ScoreSummary> {
  const log = options.log ?? (() => {});
  const started = Date.now();
  const metricVersion = options.metricVersion ?? METRIC_VERSION;
  const workers = Math.max(1, Math.min(options.workers ?? Math.max(1, Math.min(4, os.cpus().length - 1)), 16));
  const maxSamples = Math.max(1, options.maxSamples ?? 9);
  const archives = getArchives(db);
  const tasks: ScoreTask[] = [];

  for (const row of archives) {
    if (options.archiveIds && !options.archiveIds.has(row.id)) continue;
    const upToDate = row.metric_version === metricVersion && row.status !== null;
    if (!options.force && upToDate) continue;
    tasks.push({
      archiveId: row.id,
      zipPath: row.path,
      codecs: getArchiveCodecs(db, row.id),
      imageErrors: row.error_count,
      zipOkFromScan: row.zip_ok === 1,
      maxSamples,
    });
  }

  const summary: ScoreSummary = {
    totalArchives: archives.length, candidates: tasks.length, scored: 0, failed: 0,
    skipped: archives.length - tasks.length, durationMs: 0,
  };
  log(`Scoring ${tasks.length} archive(s) with ${workers} worker(s); ${summary.skipped} already up to date.`);

  let next = 0;
  const total = tasks.length;
  async function lane(): Promise<void> {
    while (true) {
      const idx = next++;
      if (idx >= total) return;
      const task = tasks[idx];
      let reply: WorkerReply;
      try {
        reply = await runWorker(task);
      } catch (err) {
        reply = { ok: false, archiveId: task.archiveId, error: errorMessage(err) };
      }
      if (reply.ok && reply.result) {
        saveQuality(db, task.archiveId, reply.result, metricVersion);
        summary.scored++;
        const q = reply.result;
        log(`[${summary.scored + summary.failed}/${total}] #${task.archiveId} ${q.category} · width ${q.widthMedian ?? "–"} · effective ${q.effectiveWidthMedian ?? "–"} · block ${q.blockinessWorst?.toFixed(2) ?? "–"} · legibility ${q.legibilityMedian?.toFixed(2) ?? "–"} · ${task.zipPath.split("/").slice(-1)[0]}`);
      } else {
        const failed = makeFailedQuality(task, "error", reply.error ?? "worker failure");
        saveQuality(db, task.archiveId, failed, metricVersion);
        summary.failed++;
        log(`[${summary.scored + summary.failed}/${total}] #${task.archiveId} FAILED: ${reply.error ?? "worker failure"}`);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(workers, Math.max(1, tasks.length)) }, () => lane()));
  summary.durationMs = Date.now() - started;
  return summary;
}
