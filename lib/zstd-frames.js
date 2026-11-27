/**
 * zstd frame walking + per-frame decompression for DSH session logs.
 *
 * Node's zstd bindings decompress only the FIRST frame of a buffer. DSH session
 * files are many concatenated frames (a 40 MB session is ~27,700 frames), so we
 * walk the frame structure ourselves and hand one frame at a time to zstd.
 *
 * Frame layout (RFC 8878):
 *   magic(4) | frame_header_descriptor(1)
 *            [window_descriptor(1) unless single-segment]
 *            [dict_id(1|2|4) by fhd&3]
 *            [frame_content_size(1|2|4|8) by fhd>>6]
 *            blocks... | [checksum(4) if fhd bit2]
 * Block header(3 LE): last(bit0) | type(bits1-2) | size(bits3-23)
 *   type 0 raw -> size bytes; 1 RLE -> 1 byte; 2 compressed -> size bytes; 3 reserved -> invalid
 */
import zlib from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528
/** Skippable frames: 0x184D2A50..0x184D2A5F. */
const SKIPPABLE_MAGIC_MASK = 0xfffffff0
const SKIPPABLE_MAGIC_BASE = 0x184d2a50

export class FrameError extends Error {
  constructor(message, offset) {
    super(message)
    this.name = 'FrameError'
    this.offset = offset
  }
}

/**
 * Walk every frame in `buf` and return their byte ranges.
 * Throws FrameError at the first structurally invalid byte.
 * @param {Buffer} buf - the complete compressed file.
 * @returns {{start: number, end: number, skippable: boolean}[]}
 */
export function findFrames(buf) {
  return walkFrames(buf, false)
}

/**
 * Walk frames until `limit` are found or the buffer runs out, tolerating a
 * truncated tail. Use this when `buf` is a head slice of a larger file (the
 * header reader) rather than the whole file.
 * @param {Buffer} buf
 * @param {number} limit
 * @returns {{start: number, end: number, skippable: boolean}[]}
 */
export function findFramesInPrefix(buf, limit) {
  return walkFrames(buf, true, limit)
}

function walkFrames(buf, allowTruncatedTail, limit = Infinity) {
  const frames = []
  let p = 0
  const stop = (at, message) => {
    if (allowTruncatedTail) return -1
    throw new FrameError(message, at)
  }
  while (p < buf.length && frames.length < limit) {
    if (p + 4 > buf.length) {
      if (stop(p, 'truncated frame magic') === -1) break
    }
    const magic = buf.readUInt32LE(p)

    if ((magic & SKIPPABLE_MAGIC_MASK) === SKIPPABLE_MAGIC_BASE) {
      if (p + 8 > buf.length) {
        if (stop(p, 'truncated skippable header') === -1) break
      }
      const size = buf.readUInt32LE(p + 4)
      const end = p + 8 + size
      if (end > buf.length) {
        if (stop(p, `skippable frame overruns buffer at ${p}`) === -1) break
      }
      frames.push({ start: p, end, skippable: true })
      p = end
      continue
    }

    if (magic !== ZSTD_MAGIC) {
      if (stop(p, `bad zstd magic 0x${magic.toString(16)} at ${p}`) === -1) break
    }
    const start = p
    p += 4

    const fhd = buf[p++]
    const fcsFlag = fhd >> 6
    const singleSegment = (fhd >> 5) & 1
    const checksumFlag = (fhd >> 2) & 1
    const dictIdFlag = fhd & 3

    if (!singleSegment) p += 1
    if (dictIdFlag === 1) p += 1
    else if (dictIdFlag === 2) p += 2
    else if (dictIdFlag === 3) p += 4

    if (fcsFlag === 0) { if (singleSegment) p += 1 }
    else if (fcsFlag === 1) p += 2
    else if (fcsFlag === 2) p += 4
    else p += 8

    let truncated = false
    for (;;) {
      if (p + 3 > buf.length) {
        if (stop(p, `truncated block header at ${p}`) === -1) { truncated = true; break }
      }
      const h = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16)
      p += 3
      const last = h & 1
      const type = (h >> 1) & 3
      const size = h >>> 3
      if (type === 3) {
        if (stop(p - 3, `reserved block type at ${p - 3}`) === -1) { truncated = true; break }
      }
      if (type === 1) {
        if (p + 1 > buf.length) {
          if (stop(p, `truncated RLE byte at ${p}`) === -1) { truncated = true; break }
        }
        p += 1
      } else {
        if (p + size > buf.length) {
          if (stop(p, `block overruns buffer at ${p}`) === -1) { truncated = true; break }
        }
        p += size
      }
      if (last) break
    }
    if (truncated) break
    if (checksumFlag) {
      if (p + 4 > buf.length) {
        if (stop(p, `truncated checksum at ${p}`) === -1) break
      }
      p += 4
    }
    frames.push({ start, end: p, skippable: false })
  }
  return frames
}

/**
 * Decompress one frame. `limit` caps the output so a hostile header cannot
 * allocate unbounded memory before we notice.
 * @param {Buffer} buf - the whole file.
 * @param {{start: number, end: number, skippable: boolean}} frame
 * @param {number} limit - maximum decompressed bytes for this frame.
 * @returns {Buffer}
 */
export function decompressFrame(buf, frame, limit) {
  if (frame.skippable) return Buffer.alloc(0)
  const slice = buf.subarray(frame.start, frame.end)
  const out = zlib.zstdDecompressSync(slice, { maxOutputLength: limit })
  return out
}
