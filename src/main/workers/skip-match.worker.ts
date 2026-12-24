import { parentPort, workerData } from 'worker_threads'
import { runSkipMatchJob, type SkipMatchJob, type SkipMatchMessage } from '../lib/skip-matcher'

const post = (msg: SkipMatchMessage): void => parentPort?.postMessage(msg)

const value = runSkipMatchJob(workerData as SkipMatchJob, (current, total) =>
  post({ type: 'progress', current, total })
)
post({ type: 'result', value })
