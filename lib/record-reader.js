import fs from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { findFrames, findFramesInPrefix, decompressFrame } from './zstd-frames.js'
import { RecordSplitter } from './record-splitter.js'
import { classify, LIMITS } from './session-store.js'

function characterSpan(text, maxChars = Infinity) {
  let chars = 0
  let end = 0
  let offset = 0
  for (const character of text) {
    offset += character.length
    if (++chars <= maxChars) end = offset
  }
  return { chars, end }
}

function formatRecord({ evt, raw }, kind, rawMode, maxChars) {
  const { role, parts } = classify(evt)
  const selected = kind === undefined ? parts : parts.filter((part) => part.kind === kind)
  const blocks = selected.map((part) => ({ kind: part.kind, chars: characterSpan(part.text).chars }))
  // Keep mixed replies readable while retaining reasoning metadata and explicit access by kind.
  const body = kind === undefined && selected.some((part) => part.kind === 'assistant')
    ? selected.filter((part) => part.kind !== 'reasoning')
    : selected
  const fullText = rawMode ? raw : body.map((part) => part.text).join('\n')
  const { chars, end } = characterSpan(fullText, maxChars)
  return {
    seq: evt.seq,
    type: evt.type ?? '',
    time: evt.time ?? 0,
    role,
    text: fullText.slice(0, end),
    truncated: chars > maxChars,
    fullChars: chars,
    blocks,
    found: true,
  }
}

function tailStatus(buf, frames) {
  const end = frames.at(-1)?.end ?? 0
  if (end === buf.length) return null
  // Prefix walking also tolerates structural corruption. Inspect only the unread suffix.
  try {
    findFrames(buf.subarray(end))
  } catch (err) {
    const reason = /^(?:truncated |.*overruns buffer)/.test(err.message) ? 'truncated-tail' : 'corrupt'
    return { reason, error: `zstd suffix at byte ${end}: ${err.message}` }
  }
  return { reason: 'corrupt', error: `Unexpected zstd suffix at byte ${end}` }
}

function probeExact(frames, decode, seq, expired) {
  let low = 0
  let high = frames.length - 1
  let candidate = null
  while (low <= high && !expired()) {
    const mid = low + Math.floor((high - low) / 2)
    const splitter = new RecordSplitter()
    const { records } = splitter.push(decode(frames[mid]).toString('utf8'))
    if (splitter.flush()) return null
    let first
    for (const raw of records) {
      const evt = JSON.parse(raw)
      if (Number.isSafeInteger(evt?.seq)) {
        first = { evt, raw }
        break
      }
    }
    if (!first) return null
    if (first.evt.seq === seq) return first
    if (first.evt.seq < seq) {
      candidate = records
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  for (const raw of candidate ?? []) {
    if (expired()) break
    const evt = JSON.parse(raw)
    if (evt?.seq === seq) return { evt, raw }
  }
  return null
}

function collect(frames, decode, from, to, exact, limit, expired, entries) {
  const splitter = new RecordSplitter()
  const decoder = new StringDecoder('utf8')
  const consume = (text) => {
    for (const raw of splitter.push(text).records) {
      if (expired()) return 'timeout'
      const evt = JSON.parse(raw)
      const seq = evt?.seq
      if (!Number.isSafeInteger(seq) || seq < from || seq > to) continue
      const entry = { evt, raw }
      if (exact) {
        entries.push(entry)
        return 'found'
      }
      // A later frame can contain a lower seq. Keep only the earliest page and its continuation.
      const index = entries.findIndex((item) => item.evt.seq > seq)
      if (index < 0) {
        if (entries.length <= limit) entries.push(entry)
      } else {
        entries.splice(index, 0, entry)
        if (entries.length > limit + 1) entries.pop()
      }
    }
    return ''
  }
  for (const frame of frames) {
    if (expired()) return 'timeout'
    const stopped = consume(decoder.write(decode(frame)))
    if (stopped) return stopped
  }
  const stopped = consume(decoder.end())
  if (stopped) return stopped
  if (expired()) return 'timeout'
  return splitter.flush() ? 'truncated-tail' : ''
}

/**
 * Read an exact sequence number or an inclusive sequence range from one session file.
 * @param {string} file
 * @param {{seq?: number, seqFrom?: number, seqTo?: number, kind?: string, raw?: boolean,
 *   maxChars?: number, limit?: number, budgetChars?: number, deadline?: number}} opts
 */
export function readRecords(file, opts = {}) {
  const {
    seq, seqFrom, seqTo, kind, raw = false,
    maxChars = 12000, limit = 5, budgetChars = 40000, deadline = Infinity,
  } = opts
  const exact = seq !== undefined
  if (exact && (seqFrom !== undefined || seqTo !== undefined)) {
    throw new TypeError('seq is mutually exclusive with seqFrom and seqTo')
  }
  if (raw && kind !== undefined) throw new TypeError('raw is mutually exclusive with kind')
  const from = seq ?? seqFrom ?? 0
  const to = seq ?? seqTo ?? Number.MAX_SAFE_INTEGER
  for (const value of [seq, seqFrom, seqTo, maxChars, limit, budgetChars]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new RangeError('Sequence numbers, limits and budgets must be nonnegative safe integers')
    }
  }
  const pageSize = Math.min(limit, 20)
  const records = []
  const result = (stopReason = '', nextSeq = 0, error = '') => ({
    records, complete: stopReason === '', stopReason, nextSeq, error,
  })
  const expired = () => Date.now() >= deadline
  if (expired()) return result('timeout', from)

  const entries = []
  let status = null
  try {
    const buf = fs.readFileSync(file)
    if (expired()) return result('timeout', from)
    const frames = findFramesInPrefix(buf, Infinity)
    if (expired()) return result('timeout', from)
    status = tailStatus(buf, frames)
    const decode = (frame) => decompressFrame(buf, frame, LIMITS.maxFrameOutput)
    if (exact) {
      let entry
      try {
        entry = probeExact(frames, decode, seq, expired)
      } catch {
        // A probe can start inside a record. A sequential pass can reconstruct it.
      }
      if (entry) entries.push(entry)
    }
    if (entries.length === 0 && from <= to) {
      const stopped = collect(frames, decode, from, to, exact, pageSize, expired, entries)
      if (stopped === 'timeout') status = { reason: stopped, error: '' }
      if (stopped === 'truncated-tail' && !status) {
        status = { reason: stopped, error: 'Incomplete JSON record at end of session' }
      }
    }
  } catch (err) {
    status = { reason: 'corrupt', error: err.message }
  }

  let remaining = budgetChars
  for (const entry of entries) {
    if (status?.reason !== 'timeout' && expired()) return result('timeout', exact ? seq : 0, status?.error)
    if (records.length >= pageSize) {
      if (status?.reason === 'timeout') break
      return result('limit', entry.evt.seq, status?.error)
    }
    const record = formatRecord(entry, kind, raw, maxChars)
    const chars = Math.min(record.fullChars, maxChars)
    if (chars > remaining) {
      if (status?.reason === 'timeout') break
      return result('budget', record.seq, status?.error)
    }
    records.push(record)
    remaining -= chars
  }
  if (status) return result(status.reason, status.reason === 'timeout' && exact ? seq : 0, status.error)
  if (expired()) return result('timeout', exact && records.length === 0 ? seq : 0)
  if (exact && records.length === 0) records.push({ seq, found: false })
  return result()
}
