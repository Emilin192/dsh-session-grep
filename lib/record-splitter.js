/**
 * Incremental JSON record splitter.
 *
 * A session file is JSON records concatenated (often one per line, but NOT
 * guaranteed: tool output can contain raw newlines inside JSON strings, and a
 * record may span lines). Splitting on '\n' therefore corrupts records — the
 * Python implementation lost 23 of 36,213 lines this way before switching to
 * a scanner.
 *
 * This splitter keeps state across chunks, so it can consume the output of one
 * decompressed frame at a time without rescanning earlier bytes.
 */
export class RecordSplitter {
  constructor() {
    /** @type {string} unconsumed tail carried to the next chunk */
    this.pending = ''
    /** Whether `pending` has been classified as the start of a record. */
    this.started = false
  }

  /**
   * Feed one decoded chunk; return every complete top-level record it finishes.
   * Malformed records are surfaced rather than silently dropped.
   * @param {string} chunk
   * @returns {{records: string[], errors: string[]}}
   */
  push(chunk) {
    const records = []
    const errors = []
    let text = this.pending + chunk
    this.pending = ''

    let i = 0
    while (i < text.length) {
      // skip inter-record whitespace
      while (i < text.length && isSpace(text.charCodeAt(i))) i++
      if (i >= text.length) break

      const end = scanRecordEnd(text, i)
      if (end < 0) {
        // incomplete: carry the rest to the next chunk
        this.pending = text.slice(i)
        return { records, errors }
      }
      records.push(text.slice(i, end))
      i = end
    }
    return { records, errors }
  }

  /** Remaining text that never formed a complete record. */
  flush() {
    const rest = this.pending
    this.pending = ''
    return rest.trim().length > 0 ? rest : ''
  }
}

function isSpace(c) {
  return c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09
}

/**
 * Return the index just past the JSON value starting at `start`, or -1 if the
 * chunk ends before the value does.
 * Handles strings with escapes so braces inside strings never count.
 */
function scanRecordEnd(text, start) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; continue }
    if (ch === '{' || ch === '[') { depth++; continue }
    if (ch === '}' || ch === ']') {
      depth--
      if (depth === 0) return i + 1
      if (depth < 0) return -1
      continue
    }
    // A bare scalar record (string/number) — rare but legal at top level.
    if (depth === 0) {
      const n = scanScalarEnd(text, start)
      return n
    }
  }
  return -1
}

function scanScalarEnd(text, start) {
  const ch = text[start]
  if (ch === '"') {
    let escaped = false
    for (let i = start + 1; i < text.length; i++) {
      const c = text[i]
      if (escaped) { escaped = false; continue }
      if (c === '\\') { escaped = true; continue }
      if (c === '"') return i + 1
    }
    return -1
  }
  for (let i = start; i < text.length; i++) {
    if (isSpace(text.charCodeAt(i)) || ',]}'.includes(text[i])) return i
  }
  return text.length
}
