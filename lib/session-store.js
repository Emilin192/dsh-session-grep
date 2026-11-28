/**
 * Session discovery + record scanning for the session-grep tools.
 *
 * Reads DSH's durable session logs at <sessionsRoot>/<workspace-dir>/<session-id>/session.v4.jsonl.zstd.
 * Pure functions over the filesystem so they can be unit-tested without DSH.
 */
import fs from 'node:fs'
import path from 'node:path'
import { findFrames, findFramesInPrefix, decompressFrame } from './zstd-frames.js'
import { RecordSplitter } from './record-splitter.js'

/** Resource ceilings. These are SCAN limits, not resident-memory targets. */
export const LIMITS = {
  maxFileBytes: 64 * 1024 * 1024,
  maxCallBytes: 256 * 1024 * 1024,
  maxFileDecompressed: 256 * 1024 * 1024,
  maxCallDecompressed: 512 * 1024 * 1024,
  maxFrameOutput: 16 * 1024 * 1024,
  maxRecordChars: 8 * 1024 * 1024,
}

const SESSION_FILE = 'session.v4.jsonl.zstd'

/**
 * List session files under `root`.
 * @param {string} root
 * @returns {{sessionId: string, path: string, sizeBytes: number, mtimeMs: number, workspaceDir: string}[]}
 */
export function discoverSessions(root) {
  const out = []
  let workspaces
  try {
    workspaces = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ws of workspaces) {
    if (!ws.isDirectory()) continue
    const wsDir = path.join(root, ws.name)
    let entries
    try {
      entries = fs.readdirSync(wsDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue
      const file = path.join(wsDir, ent.name, SESSION_FILE)
      let st
      try {
        st = fs.statSync(file)
      } catch {
        continue
      }
      if (!st.isFile()) continue
      out.push({
        sessionId: ent.name,
        path: file,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
        workspaceDir: ws.name,
      })
    }
  }
  return out
}

/**
 * Read only the header record of a session (cheap; first frame only).
 * @param {string} file
 * @returns {{id?: string, cwd?: string, createdAt?: number, version?: number} | null}
 */
export function readSessionHeader(file) {
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const head = Buffer.alloc(64 * 1024)
    const n = fs.readSync(fd, head, 0, head.length, 0)
    const buf = head.subarray(0, n)
    const frames = findFramesInPrefix(buf, 1)
    if (frames.length === 0) return null
    const text = decompressFrame(buf, frames[0], 1 << 20).toString('utf8')
    const obj = JSON.parse(text)
    return obj && obj.type === 'session' ? obj : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd) } catch { /* ignore */ }
  }
}

/**
 * Flatten a content value into `{field, text}` parts, KEEPING which kind of block
 * each string came from.
 *
 * This is the whole point of the shape: in a DSH log one `assistant/message` holds
 * BOTH the visible reply (`text`) and the model's private chain of thought
 * (`reasoning`). Flattening them into a bare string array — as this module used to
 * do — makes "what I said out loud" and "what I merely thought about" indistinguishable
 * in the search results, and reasoning is ~a third of all searchable text.
 */
export function flattenParts(content, out = [], field = 'text') {
  if (content == null) return out
  if (typeof content === 'string') { out.push({ field, text: content }); return out }
  if (Array.isArray(content)) { for (const item of content) flattenBlock(item, out, field); return out }
  if (typeof content === 'object') { flattenBlock(content, out, field); return out }
  out.push({ field, text: String(content) })
  return out
}

/** Text-only view of the same content (kept for callers that don't care about fields). */
export function flattenContent(content) {
  return flattenParts(content).map((p) => p.text)
}

function flattenBlock(block, out, field) {
  if (block == null) return
  if (typeof block === 'string') { out.push({ field, text: block }); return }
  if (typeof block !== 'object') { out.push({ field, text: String(block) }); return }
  const t = block.type || ''
  if (t === 'text') {
    const v = block.text ?? ''
    // A `text` block inside a tool result is still tool output, not an assistant
    // reply — keep the caller's field so it does not get relabelled as `assistant`.
    const f = field === 'tool_result' ? 'tool_result' : 'text'
    if (v) out.push({ field: f, text: String(v) })
    return
  }
  if (t === 'thinking' || t === 'reasoning') {
    const v = block.text ?? block.thinking ?? block.reasoning ?? ''
    if (v) out.push({ field: 'thinking', text: String(v) })
    return
  }
  if (t === 'tool-call' || t === 'tool_use' || t === 'tool_call') {
    const name = block.name ?? block.toolName ?? '?'
    const args = block.arguments ?? block.input ?? block.args ?? ''
    out.push({ field: 'tool_args', text: `[tool:${name}] ${typeof args === 'string' ? args : safeJson(args)}` })
    return
  }
  if (t === 'tool-result' || t === 'tool_result') {
    flattenParts(block.output ?? block.content ?? block.result ?? '', out, 'tool_result')
    return
  }
  if (typeof block.text === 'string') out.push({ field: 'text', text: block.text })
}

/** Which `kind` a searchable part belongs to. */
const FIELD_KIND = {
  text: 'assistant',
  thinking: 'reasoning',
  tool_args: 'tool_call',
  tool_result: 'tool_result',
}

function withKind(parts, fallbackKind = null) {
  return parts.map((p) => ({ kind: fallbackKind ?? FIELD_KIND[p.field] ?? 'assistant', field: p.field, text: p.text }))
}

function safeJson(v) {
  try { return JSON.stringify(v) } catch { return String(v) }
}

/**
 * Classify one session event into (kind, role, searchable parts).
 *
 * A `user/message` or `assistant/message` can carry several kinds of block, so each
 * *part* carries its own kind rather than the whole event getting one. That is what
 * lets a search say `assistant/reasoning` for a hit that never appeared in the reply.
 * Mirrors the Python implementation's field mapping, which was validated
 * against real logs (tool output lives under data.message.content, not data.output).
 * @param {any} evt
 * @returns {{kind: string, role: string, parts: {kind: string, field: string, text: string}[]}}
 */
export function classify(evt) {
  const type = String(evt?.type ?? '')
  const data = evt?.data ?? {}

  if (type === 'user/message') {
    // A user message's parts are `text` blocks, which FIELD_KIND would map to
    // `assistant`. Force the part kind so `kind: 'user'` filtering keeps working.
    return { kind: 'user', role: 'user', parts: withKind(flattenParts(data.content), 'user') }
  }
  if (type === 'assistant/message') {
    const msg = data.message ?? {}
    const parts = withKind(flattenParts(msg.content))
    // Event-level kind: the most useful single label for the record as a whole.
    // `reasoning` wins only when there is literally nothing else in it.
    const kinds = new Set(parts.map((p) => p.kind))
    const kind = kinds.has('assistant') ? 'assistant' : (kinds.has('reasoning') ? 'reasoning' : (parts[0]?.kind ?? 'assistant'))
    return { kind, role: 'assistant', parts }
  }
  if (type === 'tool/call' || type === 'tool_call') {
    const name = data.name ?? '?'
    const args = data.arguments
    const text = typeof args === 'string' ? args : safeJson(args ?? '')
    return { kind: 'tool_call', role: 'assistant', parts: [{ kind: 'tool_call', field: 'tool_args', text: `[${name}] ${text}` }] }
  }
  if (type === 'tool/result' || type === 'tool_result') {
    const msg = data.message ?? {}
    let parts = flattenParts(msg.content, [], 'tool_result')
    if (parts.length === 0) parts = flattenParts(data.output ?? data.content ?? data.result ?? '', [], 'tool_result')
    return { kind: 'tool_result', role: 'tool', parts: withKind(parts) }
  }
  if (data && Object.keys(data).length > 0) {
    return { kind: type || 'other', role: '?', parts: [{ kind: type || 'other', field: 'raw', text: safeJson(data) }] }
  }
  return { kind: type || 'other', role: '?', parts: [] }
}

/**
 * Stream every record of one session file, invoking `onRecord` per record.
 * Returns scan metadata; stops early when `onRecord` returns 'stop'.
 * @param {string} file
 * @param {(evt: any, position: number) => 'stop' | void} onRecord
 * @param {{signal?: AbortSignal, deadline?: number, budget?: {bytes: number, out: number}}} opts
 */
export function scanSessionFile(file, onRecord, opts = {}) {
  const meta = { records: 0, frames: 0, compressedBytes: 0, decompressedBytes: 0, stopped: null, error: null }
  let fd
  try {
    const st = fs.statSync(file)
    const size = Math.min(st.size, opts.maxFileBytes ?? LIMITS.maxFileBytes)
    meta.totalBytes = st.size
    if (st.size > size) meta.stopped = 'file-bytes'

    fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(size)
    fs.readSync(fd, buf, 0, size, 0)
    meta.compressedBytes = size

    let frames
    try {
      frames = findFrames(buf)
    } catch (err) {
      meta.error = `frame: ${err.message}`
      // The prefix walker also stops at invalid magic and reserved block types.
      // Only recover from EOF errors on files read up to their observed size.
      if (meta.stopped === 'file-bytes' || !/^(truncated |(?:block|skippable frame) overruns buffer at )/.test(err.message)) return meta

      // A live session file is appended frame by frame. A tail cut mid-frame is
      // normal for a session that is still being written, not corruption. Falling
      // back keeps those turns searchable; reporting nothing would turn "still
      // writing" into a false "no such record".
      try {
        frames = findFramesInPrefix(buf, Infinity)
        meta.stopped = 'truncated-tail'
      } catch (err2) {
        meta.error = `frame: ${err2.message}`
        return meta
      }
    }
    meta.frames = frames.length

    const splitter = new RecordSplitter()
    for (const frame of frames) {
      if (opts.signal?.aborted) { meta.stopped = 'aborted'; return meta }
      if (opts.deadline !== undefined && Date.now() > opts.deadline) { meta.stopped = 'deadline'; return meta }

      let out
      try {
        out = decompressFrame(buf, frame, opts.maxFrameOutput ?? LIMITS.maxFrameOutput)
      } catch (err) {
        meta.error = `decompress: ${err.message}`
        meta.stopped = 'corrupt'
        return meta
      }
      meta.decompressedBytes += out.length
      if (meta.decompressedBytes > (opts.maxFileDecompressed ?? LIMITS.maxFileDecompressed)) {
        meta.stopped = 'file-decompressed'
        return meta
      }

      const { records } = splitter.push(out.toString('utf8'))
      for (const raw of records) {
        if (raw.length > (opts.maxRecordChars ?? LIMITS.maxRecordChars)) continue
        let evt
        try {
          evt = JSON.parse(raw)
        } catch {
          meta.error = 'record: invalid JSON'
          continue
        }
        meta.records++
        if (onRecord(evt, meta.records - 1) === 'stop') { meta.stopped = 'callback'; return meta }
      }
    }
    const tail = splitter.flush()
    if (tail) meta.error = 'record: truncated tail'
    return meta
  } catch (err) {
    meta.error = `io: ${err.message}`
    return meta
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd) } catch { /* ignore */ }
  }
}
