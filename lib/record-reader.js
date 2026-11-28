import fs from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { findFrames, findFramesInPrefix, decompressFrame } from './zstd-frames.js'
import { RecordSplitter } from './record-splitter.js'
import { classify, LIMITS } from './session-store.js'

const INDEX_CACHE = new Map()
const INDEX_CACHE_MAX = 4
const SEQUENTIAL = Symbol('sequential')
const INCOMPLETE_RECORD = 'Incomplete JSON record at end of session'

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

function collect(frames, decode, from, to, exact, kind, limit, expired, entries, index) {
  const splitter = new RecordSplitter()
  const decoder = new StringDecoder('utf8')
  let previousSeq = -Infinity
  let origin = 0
  let restart = 0
  const consume = (text, frame) => {
    const hadPending = splitter.pending.length > 0
    const { records } = splitter.push(text)
    for (let i = 0; i < records.length; i++) {
      const raw = records[i]
      if (expired()) return 'timeout'
      const evt = JSON.parse(raw)
      const seq = evt?.seq
      if (!Number.isSafeInteger(seq)) continue
      if (index) {
        if (seq <= previousSeq) index.ordered = false
        previousSeq = seq
        if (index.frameFirstSeq[frame] === null) {
          index.frameFirstSeq[frame] = seq
          index.frameOrigin[frame] = hadPending && i === 0 ? origin : frame
          index.nonemptyFrames.push(frame)
        }
      }
      if (seq < from || seq > to) continue
      if (exact) {
        entries.push({ evt, raw })
        return 'found'
      }
      if (kind !== undefined && !classify(evt).parts.some((part) => part.kind === kind)) continue
      const entry = { evt, raw }
      // A later frame can contain a lower seq. Keep only the earliest page and its continuation.
      const position = entries.findIndex((item) => item.evt.seq > seq)
      if (position < 0) {
        if (entries.length <= limit) entries.push(entry)
      } else {
        entries.splice(position, 0, entry)
        if (entries.length > limit + 1) entries.pop()
      }
    }
    if (index && (!hadPending || records.length > 0)) origin = frame
    return ''
  }
  for (let i = 0; i < frames.length; i++) {
    if (expired()) return 'timeout'
    if (index) {
      if (!splitter.pending && !decoder.lastNeed) restart = i
      index.frameRestart[i] = restart
    }
    const stopped = consume(decoder.write(decode(frames[i])), i)
    if (stopped) return stopped
  }
  const stopped = consume(decoder.end(), frames.length - 1)
  if (stopped) return stopped
  if (expired()) return 'timeout'
  return splitter.flush() ? 'truncated-tail' : ''
}

function sameVersion(a, b) {
  return a.size === b.size && a.mtimeMs === b.mtimeMs
}

function readSnapshot(key) {
  const fd = fs.openSync(key, 'r')
  try {
    const st = fs.fstatSync(fd)
    const buf = fs.readFileSync(fd)
    return { buf, st: buf.length === st.size && sameVersion(st, fs.fstatSync(fd)) ? st : null }
  } finally {
    fs.closeSync(fd)
  }
}

function cacheIndex(key, index) {
  INDEX_CACHE.delete(key)
  INDEX_CACHE.set(key, index)
  if (INDEX_CACHE.size > INDEX_CACHE_MAX) INDEX_CACHE.delete(INDEX_CACHE.keys().next().value)
}

function buildIndex(key, st, frames, decode, from, to, kind, pageSize, expired, entries) {
  const index = {
    size: st.size,
    mtimeMs: st.mtimeMs,
    frames,
    frameFirstSeq: Array(frames.length).fill(null),
    frameOrigin: Array(frames.length).fill(null),
    ordered: true,
    nonemptyFrames: [],
    frameRestart: new Uint32Array(frames.length),
    incompleteRecord: false,
  }
  const stopped = collect(frames, decode, from, to, false, kind, pageSize, expired, entries, index)
  if (stopped !== 'timeout') {
    index.incompleteRecord = stopped === 'truncated-tail'
    cacheIndex(key, index)
  }
  return stopped
}

function collectIndexed(index, decode, from, to, kind, limit, expired, entries) {
  const { frames, frameFirstSeq, frameOrigin, nonemptyFrames, frameRestart } = index
  let low = 0
  let high = nonemptyFrames.length
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2)
    if (frameFirstSeq[nonemptyFrames[mid]] <= from) low = mid + 1
    else high = mid
  }
  const origin = low === 0 ? 0 : frameOrigin[nonemptyFrames[low - 1]]
  // The origin frame can begin with an earlier record's continuation or partial UTF-8.
  const start = frameRestart[origin]
  const splitter = new RecordSplitter()
  const decoder = new StringDecoder('utf8')
  const consume = (text) => {
    for (const raw of splitter.push(text).records) {
      if (expired()) return 'timeout'
      const evt = JSON.parse(raw)
      const seq = evt?.seq
      if (!Number.isSafeInteger(seq) || seq < from) continue
      if (seq > to) return 'done'
      if (kind !== undefined && !classify(evt).parts.some((part) => part.kind === kind)) continue
      entries.push({ evt, raw })
      if (entries.length > limit) return 'done'
    }
    return ''
  }
  for (let i = start; i < frames.length; i++) {
    if (expired()) return 'timeout'
    const stopped = consume(decoder.write(decode(frames[i])))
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
  const out = read(file, opts, true)
  return out === SEQUENTIAL ? readRecordsSequential(file, opts) : out
}

export function readRecordsSequential(file, opts = {}) {
  return read(file, opts, false)
}

function read(file, opts, useIndex) {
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
    const key = useIndex && !exact && from <= to && typeof file === 'string' ? path.resolve(file) : null
    const { buf, st } = key === null ? { buf: fs.readFileSync(file) } : readSnapshot(key)
    if (expired()) return result('timeout', from)
    let index = key === null ? undefined : INDEX_CACHE.get(key)
    if (index && (!st || !sameVersion(index, st))) {
      INDEX_CACHE.delete(key)
      index = undefined
    }
    if (index) {
      cacheIndex(key, index)
      if (!index.ordered || index.nonemptyFrames.length === 0) return SEQUENTIAL
    }
    const frames = index?.frames ?? findFramesInPrefix(buf, Infinity)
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
      let stopped
      if (index) {
        stopped = collectIndexed(index, decode, from, to, kind, pageSize, expired, entries)
        if (stopped === 'done' && index.incompleteRecord) stopped = 'truncated-tail'
      } else if (st) {
        stopped = buildIndex(key, st, frames, decode, from, to, kind, pageSize, expired, entries)
      } else {
        stopped = collect(frames, decode, from, to, exact, kind, pageSize, expired, entries)
      }
      if (stopped === 'timeout') status = { reason: stopped, error: '' }
      if (stopped === 'truncated-tail' && !status) {
        status = { reason: stopped, error: INCOMPLETE_RECORD }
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
