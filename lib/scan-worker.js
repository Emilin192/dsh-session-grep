/**
 * Worker entry: scan session logs for a literal (case-insensitive) query.
 *
 * Runs off the host's main thread because a full-corpus scan costs ~2 s of pure
 * CPU; on the main thread that would stall every other plugin callback.
 *
 * Protocol: one `parentPort` message in, one message out.
 *   in : { files: {sessionId, path}[], query, kinds[], roles[], context, limit, deadline }
 *   out: { hits, scannedSessions, complete, more, stopReason, error }
 */
import { parentPort } from 'node:worker_threads'
import { scanSessionFile, classify } from './session-store.js'

const MAX_HIT_TEXT = 800
const MAX_SNIPPET_FROM = 120
const MAX_SNIPPET_TO = 240
// Session logs replay terminal output verbatim, colour codes included. They cost
// tokens and read as noise, so drop them from the snippet we hand to the model.
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g

function clean(text) {
  return ANSI.test(text) ? text.replace(ANSI, '') : text
}

function snippet(text, needleIndex, needleLength) {
  const from = Math.max(0, needleIndex - MAX_SNIPPET_FROM)
  const to = Math.min(text.length, needleIndex + needleLength + MAX_SNIPPET_TO)
  const body = clean(text.slice(from, to))
  return { text: body.length > MAX_HIT_TEXT ? body.slice(0, MAX_HIT_TEXT) : body, truncated: body.length > MAX_HIT_TEXT || from > 0 || to < text.length }
}

function countOccurrences(haystack, needle) {
  let count = 0
  let at = 0
  for (;;) {
    const found = haystack.indexOf(needle, at)
    if (found < 0) return count
    count++
    at = found + needle.length
  }
}

function run(job) {
  const needle = String(job.query).toLowerCase()
  const kinds = new Set(job.kinds?.length ? job.kinds : ['user', 'assistant', 'reasoning', 'tool_call', 'tool_result'])
  const roles = new Set(job.roles?.length ? job.roles : ['user', 'assistant', 'tool'])
  const context = Math.max(0, Math.min(5, job.context ?? 2))
  const limit = Math.max(1, Math.min(50, job.limit ?? 10))
  const maxSessions = job.files.length

  const hits = []
  let matchedSessions = 0
  let scannedSessions = 0
  let complete = true
  let stopReason = null
  let error = null

  outer: for (const file of job.files) {
    if (Date.now() > job.deadline) { complete = false; stopReason = 'timeout'; break }

    const recent = []
    let matchedHere = false
    scannedSessions++

    const meta = scanSessionFile(file.path, (evt) => {
      const c = classify(evt)
      // Filter per PART, not per event: one assistant/message can hold both a
      // `reasoning` block and a `text` block, and `kind: 'reasoning'` must be able
      // to exclude the visible reply inside the same record (and vice versa).
      const parts = c.parts.filter((p) => kinds.has(p.kind) && roles.has(c.role))
      if (parts.length === 0) {
        recent.push('')
        if (recent.length > context + 1) recent.shift()
        return
      }
      const joined = parts.map((p) => p.text).join('\n')
      const lower = joined.toLowerCase()
      const at = lower.indexOf(needle)
      if (at < 0) {
        recent.push(joined)
        if (recent.length > context + 1) recent.shift()
        return
      }
      matchedHere = true
      // Report the kind of the part the hit actually landed in, not the event's.
      let offset = 0
      let hitPart = parts[0]
      for (const p of parts) {
        const next = offset + p.text.length
        if (at < next) { hitPart = p; break }
        offset = next + 1 // parts are joined with '\n'
      }
      const body = snippet(joined, at, needle.length)
      // `time` rides on every record at the top level (ms since epoch). Keep the
      // raw number out of the worker and let the renderer format it, so a
      // timezone or format change never touches the scan path.
      const atMs = Number(evt?.time)
      hits.push({
        sessionId: file.sessionId,
        kind: hitPart.kind,
        role: c.role,
        occurrences: countOccurrences(lower, needle),
        text: body.text,
        truncated: body.truncated,
        time: Number.isFinite(atMs) && atMs > 0 ? atMs : 0,
        seq: Number.isInteger(evt?.seq) ? evt.seq : 0,
        before: recent.filter(Boolean).slice(-context).map((t) => (t.length > 160 ? `${t.slice(0, 160)}…` : t)),
      })
      recent.push(joined)
      if (recent.length > context + 1) recent.shift()
      if (hits.length >= limit) return 'stop'
    }, { deadline: job.deadline })

    if (matchedHere) matchedSessions++
    if (meta.error && !error) error = meta.error
    if (meta.stopped === 'deadline') { complete = false; stopReason = 'timeout'; break outer }
    if (meta.stopped === 'callback') { stopReason = 'limit'; break outer }
    if (meta.stopped) {
      complete = false
      stopReason ??= meta.stopped
    }
  }

  return {
    hits,
    matchedSessions,
    scannedSessions,
    candidateSessions: maxSessions,
    complete: complete && hits.length < limit,
    more: hits.length >= limit ? 'yes' : (complete ? 'no' : 'unknown'),
    stopReason: hits.length >= limit && !stopReason ? 'limit' : stopReason,
    error,
  }
}

parentPort.once('message', (job) => {
  try {
    parentPort.postMessage(run(job))
  } catch (err) {
    parentPort.postMessage({
      hits: [], scannedSessions: 0, candidateSessions: job?.files?.length ?? 0,
      complete: false, more: 'unknown', stopReason: 'error',
      error: String((err && err.message) || err),
    })
  }
})
