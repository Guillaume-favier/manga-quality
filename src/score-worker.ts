import { parentPort, workerData } from "node:worker_threads";
import sharp from "sharp";
import { errorMessage } from "./archive.ts";
import { scoreArchive, type ScoreTask } from "./scoring.ts";

sharp.cache(false);
sharp.concurrency(1);

async function main(): Promise<void> {
  const task = workerData as ScoreTask;
  try {
    const result = await scoreArchive(task);
    parentPort?.postMessage({ ok: true, archiveId: task.archiveId, result });
  } catch (err) {
    parentPort?.postMessage({ ok: false, archiveId: task.archiveId, error: errorMessage(err) });
  }
}

void main();
