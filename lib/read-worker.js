import { parentPort } from 'node:worker_threads'
import { readRecords } from './record-reader.js'

parentPort.on('message', ({ file, opts }) => {
  try {
    parentPort.postMessage({ ok: true, result: readRecords(file, opts) })
  } catch (err) {
    parentPort.postMessage({ ok: false, error: String(err?.message ?? err) })
  }
})
