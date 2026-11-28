/**
 * Hermetic end-to-end test for the session-grep plugin.
 *
 * Two things make this test awkward, and both are deliberate:
 *
 * 1. `index.js` imports `@deepseek-ai/dsh-tools`, which inside DSH resolves to the
 *    host's own copy. A mock dropped anywhere on the plugin's real ancestor chain
 *    would ALSO become the host's resolution target and silently swap the real API
 *    for a fake. So the test copies the plugin into os.tmpdir() and puts its mock
 *    there, never touching the real tree.
 *
 * 2. `session_grep` reads `<DSH_HOME>/sessions/...`. Pointing it at the developer's
 *    real logs would make the test depend on whatever that person happens to have
 *    chatted about, and would fail on a fresh machine or in CI. So the test writes
 *    a synthetic multi-frame session file into the sandbox and sets DSH_HOME to it.
 *
 * Run: node test/run.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.dirname(here)

const MOCK = `// Throwaway stand-in so the plugin can be exercised without a DSH host.
export function defineTool(options) {
  if (!options || typeof options.name !== 'string') throw new Error('defineTool: name required')
  if (!options.parameters || typeof options.parameters !== 'object') throw new Error('defineTool: parameters required')
  if (!options.output || typeof options.output.schema !== 'object') throw new Error('defineTool: output.schema required')
  if (typeof options.output.render !== 'function') throw new Error('defineTool: output.render required')
  if (typeof options.execute !== 'function') throw new Error('defineTool: execute required')
  return options
}
`

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'session-grep-test-'))
const copyDir = path.join(sandbox, 'plugin')
const mockDir = path.join(sandbox, 'node_modules', '@deepseek-ai', 'dsh-tools')
const home = path.join(sandbox, 'home')
const workspace = '--C-test-work--'
const SESSION_ID = 'session-11111111-2222-3333-4444-555555555555'
const sessionFile = path.join(home, 'sessions', workspace, SESSION_ID, 'session.v4.jsonl.zstd')

let passed = 0
const failures = []
function check(label, condition, detail = '') {
  if (condition) { passed++; return }
  failures.push(`${label}${detail ? ` — ${detail}` : ''}`)
}

/** Write a session file as several concatenated zstd frames, like DSH does. */
function writeSession(file, frames) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const parts = frames.map((records) =>
    zlib.zstdCompressSync(Buffer.from(records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')))
  fs.writeFileSync(file, Buffer.concat(parts))
}

const header = {
  type: 'session',
  id: `session-${SESSION_ID.replace(/^session-/, '')}`,
  cwd: 'C:\\test\\work',
  createdAt: 1764000000000,
  version: 4,
}

// Frame 1 is the header (what readSessionHeader inspects). Frames 2 and 3 hold the
// body, split arbitrarily to prove the reader stitches frames rather than assuming
// one frame per file.
// Every real record carries `time` (epoch ms) at the top level; the fixtures do
// too, so the hit timestamp has a known value to assert against.
const T1 = 1764000100000
const T2 = 1764000200000
const T3 = 1764000300000
const T4 = 1764000400000
const T5 = 1764000500000

const bodyA = [
  { type: 'user/message', seq: 1, time: T1, data: { content: [{ type: 'text', text: 'please check the deploy logs' }] } },
  {
    type: 'assistant/message', seq: 2, time: T2,
    data: { message: { content: [
      { type: 'reasoning', text: 'I should grep the deploy log for the word error before answering.' },
      { type: 'text', text: '我先去翻部署日志。' },
    ] } },
  },
]
const bodyB = [
  { type: 'tool/call', seq: 3, time: T3, data: { name: 'ops_bash', arguments: '{"command":"grep -i error deploy.log"}' } },
  { type: 'tool/result', seq: 4, time: T4, data: { message: { content: [{ type: 'text', text: 'ERROR: address already in use' }] } } },
  { type: 'assistant/message', seq: 5, time: T5, data: { message: { content: [{ type: 'text', text: '端口被占用了。' }] } } },
]

try {
  fs.cpSync(pluginDir, copyDir, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}node_modules`) && !src.includes(`${path.sep}test`),
  })
  fs.mkdirSync(mockDir, { recursive: true })
  fs.writeFileSync(path.join(mockDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-tools', version: '0.0.0-test', type: 'module', main: 'index.js' }))
  fs.writeFileSync(path.join(mockDir, 'index.js'), MOCK)

  writeSession(sessionFile, [[header], bodyA, bodyB])
  process.env.DSH_HOME = home

  const mod = await import(pathToFileURL(path.join(copyDir, 'index.js')).href)

  // ── contract ─────────────────────────────────────────────────────────────
  check('exports apply', typeof mod.apply === 'function')
  check('declares inject ["tools"]', Array.isArray(mod.inject) && mod.inject.includes('tools'))

  const registered = new Map()
  mod.apply({ tools: { register: (def) => { registered.set(def.name, def); return () => {} } } })

  check('registers three tools', registered.size === 3, `got ${[...registered.keys()].join(',')}`)
  const grep = registered.get('session_grep')
  const list = registered.get('session_list')
  const read = registered.get('session_read')
  check('session_grep registered', Boolean(grep))
  check('session_list registered', Boolean(list))
  check('session_read registered', Boolean(read))
  if (!grep || !list || !read) throw new Error('tools missing')

  check('session_grep.query required', grep.parameters.query?.required === true)
  check('session_grep.query is string', grep.parameters.query?.type === 'string')
  check('session_grep.kind enum', JSON.stringify(grep.parameters.kind?.enum) === JSON.stringify(['user', 'assistant', 'reasoning', 'tool_call', 'tool_result']))
  check('session_grep.role enum', JSON.stringify(grep.parameters.role?.enum) === JSON.stringify(['user', 'assistant', 'tool']))
  check('session_list has cursor', list.parameters.cursor?.type === 'string')
  check('session_read.session required', read.parameters.session?.required === true)
  // Numeric arguments declare integer OR string. The host validates arguments
  // BEFORE execute runs, so an integer-only schema turns a model writing
  // `"seq": "113"` into `invalid arguments: "seq" must be an integer` with no
  // chance to recover. 11 of 11 such calls failed that way in a real session;
  // accepting both shapes and coercing in execute keeps the mistake harmless.
  for (const name of ['seq', 'seqFrom', 'seqTo', 'maxChars', 'limit', 'budgetChars']) {
    const types = (read.parameters[name]?.oneOf ?? []).map((b) => b.type)
    check(`session_read.${name} accepts integer or string`, JSON.stringify(types) === JSON.stringify(['integer', 'string']))
  }
  for (const def of [grep, list, read]) {
    check(`${def.name}.output.schema.open=false`, def.output.schema.additionalProperties === false)
  }
  // A closed schema rejects any field it does not declare, so a new property must
  // be added to the hit's OWN object too — not just the outer one.
  check('grep hit schema declares seq', grep.output.schema.properties.hits.items.properties.seq?.type === 'integer')
  check('read record schema declares blocks', read.output.schema.properties.records.items.properties.blocks?.type === 'array')

  // ── session_list against the synthetic file ───────────────────────────────
  const listed = await list.execute({ limit: 3 }, {})
  check('session_list returns the synthetic session', listed.sessions.length === 1, JSON.stringify(listed.sessions))
  check('session_list total >= returned', listed.total >= listed.sessions.length)
  check('session_list reads cwd from the header', listed.sessions[0]?.cwd === 'C:\\test\\work', String(listed.sessions[0]?.cwd))
  check('session_list reads createdAt from the header', listed.sessions[0]?.startedAt === new Date(1764000000000).toISOString(), String(listed.sessions[0]?.startedAt))
  const rendered = list.output.render({}, listed)
  check('session_list render is text blocks', Array.isArray(rendered) && rendered.every((b) => b.type === 'text' && typeof b.text === 'string'))

  // ── grep across concatenated frames ──────────────────────────────────────
  // 'deploy' appears in frame 2 (user text + reasoning) and frame 3 (tool args),
  // so a hit proves the reader did not stop after the first frame.
  const hit = await grep.execute({ query: 'deploy', limit: 10, context: 0, timeoutMs: 5000 }, {})
  check('grep finds matches across frames', hit.hits.length >= 3, `got ${hit.hits.length}`)
  check('hit shape', hit.hits.every((h) => typeof h.sessionId === 'string' && typeof h.text === 'string' && typeof h.kind === 'string'))
  check('grep is complete', hit.complete === true)
  check('elapsedMs is a number', typeof hit.elapsedMs === 'number')

  const kinds = new Set(hit.hits.map((h) => h.kind))
  check('grep sees the user message', kinds.has('user'), [...kinds].join(','))
  check('grep sees reasoning', kinds.has('reasoning'), [...kinds].join(','))
  check('grep sees tool args', kinds.has('tool_call'), [...kinds].join(','))

  // ── hit timestamps ───────────────────────────────────────────────────────
  // The record `time` must survive classify -> worker -> host unchanged, so the
  // render can show when it was said instead of only which session said it.
  const hitTimes = hit.hits.map((h) => h.time)
  check('hit carries a numeric time', hitTimes.every((t) => typeof t === 'number' && t > 0), JSON.stringify(hitTimes))
  check('hit time matches its record', hitTimes.every((t) => [T1, T2, T3, T4, T5].includes(t)), JSON.stringify(hitTimes))
  const userHit = hit.hits.find((h) => h.kind === 'user')
  check('user hit time is the user record', userHit?.time === T1, String(userHit?.time))
  const reasoningHit = hit.hits.find((h) => h.kind === 'reasoning')
  check('reasoning hit shares the reply record time', reasoningHit?.time === T2, String(reasoningHit?.time))
  const stamped = grep.output.render({}, hit)[0].text
  check('render shows a formatted timestamp', /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(stamped), stamped)

  // ── hit seq: the identity that makes a hit addressable ────────────────────
  // Timestamps collide (four consecutive records in a real log share one
  // millisecond), so `seq` is the only key that can be handed to session_read.
  check('hit carries an integer seq', hit.hits.every((h) => Number.isInteger(h.seq) && h.seq > 0), JSON.stringify(hit.hits.map((h) => h.seq)))
  const seqOfUserRecord = hit.hits.filter((h) => h.kind === 'user').map((h) => h.seq)
  check('hit seq matches its record', seqOfUserRecord.includes(1), JSON.stringify(seqOfUserRecord))
  check('render shows the seq', /·\s*#\d+/.test(stamped), stamped)

  // ── per-kind filtering ───────────────────────────────────────────────────
  const onlyReasoning = await grep.execute({ query: 'deploy', kind: 'reasoning', limit: 10, context: 0, timeoutMs: 5000 }, {})
  check('kind=reasoning returns only reasoning', onlyReasoning.hits.length > 0 && onlyReasoning.hits.every((h) => h.kind === 'reasoning'), JSON.stringify(onlyReasoning.hits.map((h) => h.kind)))
  check('kind=reasoning excludes the visible reply in the same record', onlyReasoning.hits.every((h) => !h.text.includes('我先去翻部署日志')), JSON.stringify(onlyReasoning.hits.map((h) => h.text)))

  const onlyAssistant = await grep.execute({ query: 'deploy', kind: 'assistant', limit: 10, context: 0, timeoutMs: 5000 }, {})
  check('kind=assistant excludes reasoning', onlyAssistant.hits.every((h) => h.kind === 'assistant'), JSON.stringify(onlyAssistant.hits.map((h) => h.kind)))

  const toolResultHit = await grep.execute({ query: 'address already in use', kind: 'tool_result', limit: 5, context: 0, timeoutMs: 5000 }, {})
  check('kind=tool_result finds tool output', toolResultHit.hits.length === 1, JSON.stringify(toolResultHit.hits.map((h) => h.kind)))

  // ── short-form session prefix (what session_list displays) must resolve ──
  const shortId = SESSION_ID.replace(/^session-/, '').slice(0, 8)
  const viaShort = await grep.execute({ query: 'deploy', session: shortId, limit: 1, timeoutMs: 5000 }, {})
  check('displayed short id resolves', viaShort.status !== 'error' && viaShort.hits.length === 1, `session=${shortId} status=${viaShort.status}`)

  // ── a query that cannot occur must report a clean miss ───────────────────
  const miss = await grep.execute({ query: `zz${Date.now()}zz`, limit: 1, timeoutMs: 5000 }, {})
  check('clean miss has no hits', miss.hits.length === 0)
  check('clean miss is complete', miss.complete === true)
  check('clean miss more=no', miss.more === 'no')

  // ── argument validation ──────────────────────────────────────────────────
  for (const [label, args] of [
    ['empty query', { query: '   ' }],
    ['bad since', { query: 'x', since: 'nope' }],
    ['unknown prefix', { query: 'x', session: 'zzzzzzzzzz' }],
  ]) {
    let threw = false
    try { await grep.execute(args, {}) } catch { threw = true }
    check(`${label} throws`, threw)
  }

  // ── render: own session vs. foreign, and the kind labels ─────────────────
  const ownId = SESSION_ID
  const withSelf = { status: 'ok', query: 'q', hits: [{ sessionId: ownId, kind: 'user', role: 'user', occurrences: 1, text: 'x', truncated: false, before: [] }], scannedSessions: 1, matchedSessions: 1, candidateSessions: 1, currentSessionId: ownId, elapsedMs: 5, complete: true, more: 'no', stopReason: '', error: '' }
  check('own-session hit is labelled', /当前会话/.test(grep.output.render({}, withSelf)[0].text))
  const other = { ...withSelf, currentSessionId: 'session-99999999-8888-7777-6666-555555555555' }
  check('foreign hit is not labelled', !/当前会话/.test(grep.output.render({}, other)[0].text))

  const withReasoning = { ...withSelf, hits: [{ sessionId: ownId, kind: 'reasoning', role: 'assistant', occurrences: 1, text: 'thought', truncated: false, before: [] }] }
  check('reasoning hit is labelled 思考', /思考/.test(grep.output.render({}, withReasoning)[0].text))
  const withReply = { ...withSelf, hits: [{ sessionId: ownId, kind: 'assistant', role: 'assistant', occurrences: 1, text: 'said', truncated: false, before: [] }] }
  const replyText = grep.output.render({}, withReply)[0].text
  check('reply hit is labelled 回复', /回复/.test(replyText))
  check('reply hit is not labelled 思考', !/思考/.test(replyText))

  // ── render of an empty result must not claim a definitive "not found" ────
  const partialEmpty = { status: 'partial', query: 'q', hits: [], scannedSessions: 2, candidateSessions: 9, elapsedMs: 10, complete: false, more: 'unknown', stopReason: 'timeout', error: '' }
  const text = grep.output.render({}, partialEmpty)[0].text
  check('partial empty says scan incomplete', /不完整|未找到/.test(text), text)

  // ── session_read: the second half of a search ────────────────────────────
  // The whole point is reaching a record that never matched the query, so these
  // run against the same synthetic session and by seq alone.
  const readOne = await read.execute({ session: SESSION_ID, seq: 2 }, {})
  check('read by seq finds the record', readOne.found === 1 && readOne.records.length === 1, JSON.stringify({ status: readOne.status, found: readOne.found }))
  check('read by seq returns the full visible reply', readOne.records[0]?.text.includes('我先去翻部署日志'), String(readOne.records[0]?.text))
  check('read default hides reasoning text but reports it', readOne.records[0]?.blocks.some((b) => b.kind === 'reasoning') && !readOne.records[0]?.text.includes('I should grep the deploy log'), JSON.stringify({ blocks: readOne.records[0]?.blocks, text: readOne.records[0]?.text }))
  check('read reports the visible reply block', readOne.records[0]?.blocks.some((b) => b.kind === 'assistant'), JSON.stringify(readOne.records[0]?.blocks))

  const readThinking = await read.execute({ session: SESSION_ID, seq: 2, kind: 'reasoning' }, {})
  check('read kind=reasoning returns only the thinking', readThinking.records[0]?.text.includes('I should grep the deploy log') && !readThinking.records[0]?.text.includes('我先去翻部署日志'), String(readThinking.records[0]?.text))

  const readRange = await read.execute({ session: SESSION_ID, seqFrom: 1, seqTo: 3 }, {})
  const rangeSeqs = readRange.records.map((r) => r.seq)
  check('read range is inclusive and ordered', JSON.stringify(rangeSeqs) === JSON.stringify([1, 2, 3]), JSON.stringify(rangeSeqs))

  const readMissing = await read.execute({ session: SESSION_ID, seq: 999999 }, {})
  check('read reports a missing seq as not_found', readMissing.status === 'not_found' && readMissing.records[0]?.found === false, JSON.stringify(readMissing.records))

  // The tool clamps maxChars to >= 500 and this fixture's blocks are shorter than
  // that, so both bounds are asserted one layer down where the limits actually live.
  const { readRecords } = await import(pathToFileURL(path.join(copyDir, 'lib', 'record-reader.js')).href)
  const clipped = readRecords(sessionFile, { seq: 2, kind: 'reasoning', maxChars: 20 })
  check('reader honours maxChars and reports fullChars', clipped.records[0]?.truncated === true && clipped.records[0]?.text.length <= 20 && clipped.records[0]?.fullChars > 20, JSON.stringify({ len: clipped.records[0]?.text.length, full: clipped.records[0]?.fullChars }))
  const readClipped = await read.execute({ session: SESSION_ID, seq: 2, maxChars: 500, kind: 'reasoning' }, {})
  check('read passes maxChars through to the reader', readClipped.records[0]?.truncated === false && readClipped.records[0]?.fullChars === clipped.records[0]?.fullChars, JSON.stringify({ truncated: readClipped.records[0]?.truncated, full: readClipped.records[0]?.fullChars }))

  const readRaw = await read.execute({ session: SESSION_ID, seq: 2, raw: true }, {})
  check('read raw returns the stored JSON', readRaw.records[0]?.text.includes('"assistant/message"') || readRaw.records[0]?.text.includes('"message"'), String(readRaw.records[0]?.text).slice(0, 120))

  // The tool clamps budgetChars to >= 2000, which this tiny fixture can never
  // reach — so the budget path is asserted one layer down, where the limit lives.
  const budgeted = readRecords(sessionFile, { seqFrom: 1, seqTo: 5, budgetChars: 10, maxChars: 100 })
  check('reader stops at the budget and points at nextSeq', budgeted.complete === false && budgeted.stopReason === 'budget' && budgeted.nextSeq > 0, JSON.stringify({ complete: budgeted.complete, stop: budgeted.stopReason, next: budgeted.nextSeq }))
  const limited = readRecords(sessionFile, { seqFrom: 1, seqTo: 5, limit: 2 })
  check('reader stops at the limit and points at nextSeq', limited.complete === false && limited.stopReason === 'limit' && limited.nextSeq === 3, JSON.stringify({ stop: limited.stopReason, next: limited.nextSeq }))

  for (const [label, args] of [
    ['seq with a range', { session: SESSION_ID, seq: 1, seqFrom: 1 }],
    ['a range missing its end', { session: SESSION_ID, seqFrom: 1 }],
    ['a reversed range', { session: SESSION_ID, seqFrom: 5, seqTo: 2 }],
    ['raw with kind', { session: SESSION_ID, seq: 1, raw: true, kind: 'user' }],
    ['no selector at all', { session: SESSION_ID }],
  ]) {
    let threw = false
    try { await read.execute(args, {}) } catch { threw = true }
    check(`read rejects ${label}`, threw)
  }

  const readRender = read.output.render({}, readOne)[0].text
  check('read render is text blocks', typeof readRender === 'string' && readRender.length > 0)
  check('read render shows the seq', /#2/.test(readRender), readRender)

  // Stringified integers must behave exactly like numbers. The host schema now
  // admits both so the call survives validation; execute still has to coerce.
  const seqList = (r) => JSON.stringify(r.records.map((x) => x.seq))
  const readStringSeq = await read.execute({ session: SESSION_ID, seq: '2', maxChars: '8000', limit: '1' }, {})
  check('read accepts a stringified seq', seqList(readStringSeq) === '[2]', JSON.stringify(readStringSeq))
  check('read stringified seq returns the same record as numeric',
    JSON.stringify(readStringSeq.records) === JSON.stringify(readOne.records))
  const readStringRange = await read.execute({ session: SESSION_ID, seqFrom: '1', seqTo: '3', limit: '3' }, {})
  check('read accepts a stringified range', seqList(readStringRange) === seqList(readRange), JSON.stringify(readStringRange))
  const readStringOnlySeq = await read.execute({ session: SESSION_ID, seq: '2' }, {})
  check('read accepts a stringified seq on its own', seqList(readStringOnlySeq) === '[2]')
  for (const [label, badSeq] of [['word', 'abc'], ['empty', ''], ['decimal', '1.5'], ['exponent', '1e3']]) {
    let threw = false
    try { await read.execute({ session: SESSION_ID, seq: badSeq }, {}) } catch { threw = true }
    check(`read rejects a ${label} stringified seq`, threw)
  }
  // A negative seq is rejected downstream (nonnegative-safe-integer check inside
  // the reader), not by the schema, so it must behave IDENTICALLY as a number and
  // as a string — parity, not "throws". Asserting a throw here would have been a
  // wrong expectation about pre-existing numeric behaviour. `elapsedMs` is wall
  // clock and differs between the two calls, so compare everything BUT that.
  const numNeg = await read.execute({ session: SESSION_ID, seq: -1 }, {})
  const strNeg = await read.execute({ session: SESSION_ID, seq: '-1' }, {})
  const withoutTiming = ({ elapsedMs: _drop, ...rest }) => JSON.stringify(rest)
  check('read treats a stringified negative seq exactly like a numeric one',
    withoutTiming(numNeg) === withoutTiming(strNeg), `${withoutTiming(numNeg)} vs ${withoutTiming(strNeg)}`)
  check('read negative seq yields no records', numNeg.records.length === 0 && strNeg.records.length === 0)

  // ── classification: per-block kinds, not per-event ───────────────────────
  const { classify } = await import(pathToFileURL(path.join(copyDir, 'lib', 'session-store.js')).href)

  const mixed = classify({
    type: 'assistant/message',
    data: { message: { content: [
      { type: 'reasoning', text: 'I should check the logs first' },
      { type: 'text', text: '我来查一下日志。' },
    ] } },
  })
  check('mixed event yields two parts', mixed.parts.length === 2, JSON.stringify(mixed.parts))
  check('mixed event part kinds', JSON.stringify(mixed.parts.map((p) => p.kind)) === JSON.stringify(['reasoning', 'assistant']))
  check('mixed event kind prefers assistant', mixed.kind === 'assistant')

  const thinkOnly = classify({
    type: 'assistant/message',
    data: { message: { content: [{ type: 'reasoning', text: 'hmm' }] } },
  })
  check('reasoning-only event is kind reasoning', thinkOnly.kind === 'reasoning')
  check('reasoning-only event part kind', thinkOnly.parts[0]?.kind === 'reasoning')

  const toolBlock = classify({
    type: 'tool/result',
    data: { message: { content: [{ type: 'text', text: 'file listing' }] } },
  })
  check('text inside a tool result stays tool_result', toolBlock.parts[0]?.kind === 'tool_result', JSON.stringify(toolBlock.parts))

  // ── P0 range index ──────────────────────────────────────────────────────
  const { readRecordsSequential } = await import(pathToFileURL(path.join(copyDir, 'lib', 'record-reader.js')).href)
  const hasSequential = typeof readRecordsSequential === 'function'
  check('P0 exports the sequential reader', hasSequential)

  function checkSequential(label, file, opts, indexed = readRecords(file, opts)) {
    if (!hasSequential) {
      check(label, false, 'readRecordsSequential is not exported')
      return
    }
    const expected = JSON.stringify(readRecordsSequential(file, opts))
    const actual = JSON.stringify(indexed)
    check(label, actual === expected, actual === expected ? '' : `expected ${expected}; got ${actual}`)
  }

  const recordBytes = (record) => Buffer.from(JSON.stringify(record) + '\n', 'utf8')
  const fixture = (name) => path.join(sandbox, `${name}.zstd`)
  const writeChunks = (file, chunks) =>
    fs.writeFileSync(file, Buffer.concat(chunks.map((chunk) => zlib.zstdCompressSync(chunk))))
  const message = (seq, text = `message ${seq}`) => ({
    type: 'user/message', seq, time: T1 + seq, data: { content: [{ type: 'text', text }] },
  })
  const seqs = (result) => JSON.stringify(result.records.map(({ seq }) => seq))

  const differentialFile = fixture('differential')
  writeSession(differentialFile, [[header], ...Array.from({ length: 32 }, (_, i) => [
    message(3 * i + 1), message(3 * i + 2),
  ])])
  readRecords(differentialFile, { seqFrom: 1, seqTo: 96 })
  const ranges = [
    { seqFrom: 0, seqTo: 3 },
    { seqFrom: 94, seqTo: 100 },
    { seqFrom: 48, seqTo: 48 },
    { seqFrom: 60, seqTo: 65, budgetChars: 0 },
  ]
  let seed = 0x5eed
  function randomInt(max) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % max
  }
  for (let i = 0; i < 10; i++) {
    const seqFrom = randomInt(100)
    ranges.push({ seqFrom, seqTo: seqFrom + randomInt(40), limit: 1 + randomInt(10) })
  }
  for (const [i, opts] of ranges.entries()) {
    checkSequential(`P0 differential range ${i + 1} ${JSON.stringify(opts)}`, differentialFile, opts)
  }

  const kindFile = fixture('kind-filter')
  const kindRecords = Array.from({ length: 32 }, (_, i) => {
    const seq = i + 1
    if (seq === 8) return { ...bodyA[1], seq }
    if (seq === 24) return { ...bodyB[2], seq }
    return { ...bodyB[0], seq }
  })
  writeSession(kindFile, [
    [header], kindRecords.slice(0, 12), kindRecords.slice(12, 22), kindRecords.slice(22),
    [message(33), { ...bodyB[1], seq: 34 }, { type: 'assistant/message', seq: 35,
      data: { message: { content: [{ type: 'reasoning', text: 'hmm' }] } } }],
  ])
  const assistantRange = { seqFrom: 1, seqTo: 32, kind: 'assistant', limit: 5 }
  const assistantPage = readRecords(kindFile, assistantRange)
  check('P1b only matching records count toward limit',
    seqs(assistantPage) === '[8,24]' && assistantPage.records.every(({ text }) => text.length > 0),
    JSON.stringify(assistantPage))
  check('P1b short page exhausts the matching records',
    assistantPage.complete && assistantPage.stopReason === '' && assistantPage.nextSeq === 0,
    JSON.stringify({ complete: assistantPage.complete, stopReason: assistantPage.stopReason, nextSeq: assistantPage.nextSeq }))
  const firstAssistant = readRecords(kindFile, { ...assistantRange, limit: 1 })
  check('P1b nextSeq skips non-matches',
    seqs(firstAssistant) === '[8]' && !firstAssistant.complete &&
    firstAssistant.stopReason === 'limit' && firstAssistant.nextSeq === 24, JSON.stringify(firstAssistant))
  const exactWithoutKind = readRecords(kindFile, { seq: 35, kind: 'assistant' })
  check('P1b exact read finds reasoning-only record with empty assistant text',
    seqs(exactWithoutKind) === '[35]' && exactWithoutKind.records[0]?.found === true &&
    exactWithoutKind.records[0]?.text === '', JSON.stringify(exactWithoutKind))

  for (const kind of ['user', 'assistant', 'reasoning', 'tool_call', 'tool_result']) {
    for (const opts of [
      { seqFrom: 1, seqTo: 35, limit: 1 },
      { seqFrom: 7, seqTo: 35, limit: 5 },
      { seqFrom: 23, seqTo: 35, budgetChars: 0 },
    ]) {
      checkSequential(`P1b differential ${kind} ${JSON.stringify(opts)}`, kindFile, { ...opts, kind })
    }
  }

  const speedSession = 'session-66666666-7777-8888-9999-000000000000'
  const speedFile = path.join(home, 'sessions', workspace, speedSession, 'session.v4.jsonl.zstd')
  writeSession(speedFile, [[{ ...header, id: speedSession }],
    ...Array.from({ length: 4000 }, (_, i) => [message(i + 1)])])
  const speedOpts = { seqFrom: 3900, seqTo: 3902 }
  const timerOrder = []
  const timerDone = new Promise((resolve) => setTimeout(() => {
    timerOrder.push('timer')
    resolve()
  }, 0))
  const workerColdStart = performance.now()
  const workerPage = await read.execute({ session: speedSession, ...speedOpts }, {})
  const workerColdMs = performance.now() - workerColdStart
  timerOrder.push('read')
  await timerDone
  check('P1a session_read returns the requested cold range',
    workerPage.status === 'ok' && workerPage.complete &&
    seqs(workerPage) === '[3900,3901,3902]' &&
    workerPage.records.every(({ seq, text }) => text === `message ${seq}`), JSON.stringify(workerPage))
  check('P1a timer fires before the cold session_read completes',
    timerOrder[0] === 'timer', timerOrder.join(' -> '))
  // The P1a requirement is a PERSISTENT worker: if the worker is torn down after
  // every reply the module-level index cache dies with it, and every call costs a
  // full cold read again (~1.7 s instead of ~12 ms). Timing the second call is the
  // only black-box way to catch that regression; a correctness-only assertion
  // passes either way.
  const workerWarmStart = performance.now()
  const workerWarm = await read.execute({ session: speedSession, ...speedOpts }, {})
  const workerWarmMs = performance.now() - workerWarmStart
  check('P1a second session_read reuses the worker and its index',
    workerWarmMs < workerColdMs * 0.5,
    `cold=${workerColdMs.toFixed(2)} ms, warm=${workerWarmMs.toFixed(2)} ms`)
  check('P1a reused worker still returns the same page',
    JSON.stringify(workerWarm.records) === JSON.stringify(workerPage.records))

  const coldStart = performance.now()
  const cold = readRecords(speedFile, speedOpts)
  const coldMs = performance.now() - coldStart
  const warmStart = performance.now()
  const warm = readRecords(speedFile, speedOpts)
  const warmMs = performance.now() - warmStart
  check('P0 timed reads both return the requested page',
    cold.complete && warm.complete && seqs(cold) === '[3900,3901,3902]' && JSON.stringify(warm) === JSON.stringify(cold))
  check('P0 warm range read takes less than 60% of cold time', warmMs < coldMs * 0.6,
    `cold=${coldMs.toFixed(2)} ms, warm=${warmMs.toFixed(2)} ms`)

  const utf8File = fixture('split-utf8')
  const utf8Text = '前💡后'
  const utf8Bytes = recordBytes(message(2, utf8Text))
  const splitAt = utf8Bytes.indexOf(Buffer.from('💡')) + 2
  writeChunks(utf8File, [recordBytes(message(1)), utf8Bytes.subarray(0, splitAt), utf8Bytes.subarray(splitAt)])
  readRecords(utf8File, { seqFrom: 1, seqTo: 2 })
  const utf8Page = readRecords(utf8File, { seqFrom: 2, seqTo: 2 })
  check('P0 split UTF-8 emoji survives the indexed read',
    utf8Page.complete && seqs(utf8Page) === '[2]' && utf8Page.records[0]?.text === utf8Text, JSON.stringify(utf8Page))

  const longFile = fixture('split-long')
  const longBytes = recordBytes(message(2, 'x'.repeat(8192)))
  writeChunks(longFile, [
    recordBytes(message(1)),
    longBytes.subarray(0, 2048),
    longBytes.subarray(2048, 4096),
    longBytes.subarray(4096, 6144),
    Buffer.concat([longBytes.subarray(6144), recordBytes(message(3))]),
    recordBytes(message(4)),
  ])
  readRecords(longFile, { seqFrom: 1, seqTo: 4 })
  const afterLong = readRecords(longFile, { seqFrom: 3, seqTo: 4 })
  check('P0 range after a four-frame record includes its same-frame successor',
    afterLong.complete && seqs(afterLong) === '[3,4]', JSON.stringify(afterLong))

  const unorderedFile = fixture('unordered')
  writeSession(unorderedFile, [[message(10)], [message(20)], [message(3)]])
  const unorderedOpts = { seqFrom: 0, seqTo: 30, limit: 1 }
  readRecords(unorderedFile, unorderedOpts)
  const unorderedPage = readRecords(unorderedFile, unorderedOpts)
  checkSequential('P0 unordered range matches sequential scan', unorderedFile, unorderedOpts, unorderedPage)
  check('P0 unordered range returns seq 3 before seq 10',
    seqs(unorderedPage) === '[3]' && unorderedPage.nextSeq === 10 &&
    unorderedPage.stopReason === 'limit' && !unorderedPage.complete, JSON.stringify(unorderedPage))

  const appendFile = fixture('append')
  writeSession(appendFile, [[message(1)], [message(2)]])
  const appendOpts = { seqFrom: 2, seqTo: 3 }
  const beforeAppend = readRecords(appendFile, appendOpts)
  check('P0 range before append sees only seq 2',
    beforeAppend.complete && seqs(beforeAppend) === '[2]', JSON.stringify(beforeAppend))
  fs.appendFileSync(appendFile, zlib.zstdCompressSync(recordBytes(message(3))))
  const afterAppend = readRecords(appendFile, appendOpts)
  check('P0 range after append sees seq 3',
    afterAppend.complete && seqs(afterAppend) === '[2,3]', JSON.stringify(afterAppend))

  // Same byte length, different content. The buffer is re-read from disk on every
  // call, so a stale index over *unchanged frame boundaries* still decodes the new
  // bytes correctly — this case verifies that, and that nothing crashes when size
  // alone cannot tell the two files apart. (It does NOT prove the mtime check is
  // load-bearing: only shifted frame boundaries at an identical size would, and
  // zstd's content-dependent output length makes that impractical to construct.)
  const padTo = (buffer, size) => {
    const need = size - buffer.length
    if (need === 0) return buffer
    if (need < 8) throw new Error(`cannot pad ${need} bytes`)
    const skip = Buffer.alloc(need)
    skip.writeUInt32LE(0x184d2a50, 0)
    skip.writeUInt32LE(need - 8, 4)
    return Buffer.concat([buffer, skip])
  }
  const replacedFile = fixture('same-size-replace')
  const originalFrames = Buffer.concat([
    zlib.zstdCompressSync(recordBytes(message(1, 'AAAA'))),
    zlib.zstdCompressSync(recordBytes(message(2, 'BBBB'))),
  ])
  const rewrittenFrames = Buffer.concat([
    zlib.zstdCompressSync(recordBytes(message(1, 'XXXX'))),
    zlib.zstdCompressSync(recordBytes(message(2, 'YYYY'))),
  ])
  const targetSize = Math.max(originalFrames.length, rewrittenFrames.length) + 16
  fs.mkdirSync(path.dirname(replacedFile), { recursive: true })
  fs.writeFileSync(replacedFile, padTo(originalFrames, targetSize))
  const replacedOpts = { seqFrom: 1, seqTo: 2 }
  const beforeReplace = readRecords(replacedFile, replacedOpts)
  check('P0 same-size setup reads the original text',
    beforeReplace.records.map(({ text }) => text).join(',') === 'AAAA,BBBB',
    JSON.stringify(beforeReplace.records.map(({ text }) => text)))
  fs.writeFileSync(replacedFile, padTo(rewrittenFrames, targetSize))
  check('P0 same-size replacement really keeps the byte length',
    fs.statSync(replacedFile).size === targetSize,
    `${targetSize} -> ${fs.statSync(replacedFile).size}`)
  const afterReplace = readRecords(replacedFile, replacedOpts)
  check('P0 same-size replacement is not served from a stale index',
    afterReplace.records.map(({ text }) => text).join(',') === 'XXXX,YYYY',
    JSON.stringify(afterReplace.records.map(({ text }) => text)))

  const headerFile = fixture('unsequenced-header')
  writeSession(headerFile, [[header], [message(10)], [message(20)]])
  readRecords(headerFile, { seqFrom: 0, seqTo: 20 })
  const fromHeader = readRecords(headerFile, { seqFrom: 0, seqTo: 20 })
  check('P0 range starting before the first seq accepts an unsequenced header',
    fromHeader.complete && seqs(fromHeader) === '[10,20]', JSON.stringify(fromHeader))

  const corruptFile = fixture('out-of-range-corrupt')
  writeChunks(corruptFile, [
    recordBytes(message(1)), recordBytes(message(2)), recordBytes(message(3)),
    Buffer.from('{"seq":4,"data":}\n', 'utf8'),
  ])
  const corruptOpts = { seqFrom: 2, seqTo: 2 }
  readRecords(corruptFile, corruptOpts)
  const corruptPage = readRecords(corruptFile, corruptOpts)
  checkSequential('P0 out-of-range corrupt JSON matches sequential scan', corruptFile, corruptOpts, corruptPage)
  check('P0 out-of-range corrupt JSON reports corrupt and retains the page',
    !corruptPage.complete && corruptPage.stopReason === 'corrupt' &&
    seqs(corruptPage) === '[2]', JSON.stringify(corruptPage))
  // ── P2 continuation and size hints ─────────────────────────────────────
  const pageArgs = { session: shortId, seqFrom: 1, seqTo: 5, kind: 'assistant',
    limit: 1, maxChars: '500', budgetChars: 3000 }
  const firstPage = await read.execute(pageArgs)
  const hintJSON = (args, page) =>
    read.output.render(args, page)[0].text.match(/^还有内容。续读参数：\n(\{[^\n]+\})$/m)?.[1]
  const parsed = JSON.parse(hintJSON(pageArgs, firstPage) ?? 'null')
  check('P2 continuation uses a numeric seq', typeof parsed?.seq === 'number')
  check('P2 continuation preserves kind', parsed?.kind === 'assistant')
  check('P2 continuation omits range keys', parsed && !('seqFrom' in parsed) && !('seqTo' in parsed))
  check('P2 continuation preserves the session and explicit limits',
    parsed?.session === shortId && parsed.limit === 1 && parsed.maxChars === '500' && parsed.budgetChars === 3000)
  const nextPage = parsed && await read.execute(parsed)
  const combined = [...firstPage.records, ...(nextPage?.records ?? [])].map(({ seq }) => seq)
  check('P2 continuation JSON executes and returns the next matching seq in order',
    nextPage?.status === 'ok' && seqs(firstPage) === '[2]' && seqs(nextPage) === '[5]' &&
    combined.every((seq, i) => i === 0 || seq > combined[i - 1]), JSON.stringify(combined))

  const rawArgs = { session: shortId, seqFrom: 1, seqTo: 5, raw: true, limit: 1 }
  const rawPage = await read.execute(rawArgs)
  const rawNext = JSON.parse(hintJSON(rawArgs, rawPage) ?? 'null')
  check('P2 raw continuation preserves raw and leaves out kind and implicit limits',
    rawNext?.raw === true && !('kind' in rawNext) && !('maxChars' in rawNext) && !('budgetChars' in rawNext))

  // The host replays recorded calls through `render(args, value)`, so `args` can be
  // missing or predate the current schema. An old record must not become a render
  // error, and the hint must still be executable on its own.
  for (const replayArgs of [undefined, null, {}]) {
    let hint = null
    let failure = ''
    try {
      hint = hintJSON(replayArgs, firstPage)
    } catch (error) {
      failure = error.message
    }
    const parsedHint = hint === null ? null : JSON.parse(hint)
    let replayStatus = 'skipped'
    if (parsedHint) {
      try {
        replayStatus = (await read.execute(parsedHint)).status
      } catch (error) {
        replayStatus = `threw: ${error.message}`
      }
    }
    // Without call args the only session known to the renderer is the full id from
    // the result, so compare against that rather than the short display form.
    const expectedSession = [{ id: shortId }, { id: SESSION_ID }].find((c) => parsedHint?.session === c.id)?.id
    check(`P2 continuation survives a replay without call args (${JSON.stringify(replayArgs) ?? 'undefined'})`,
      failure === '' && parsedHint !== null && expectedSession !== undefined && replayStatus === 'ok',
      failure || `${hint} -> ${replayStatus}`)
  }

  fs.appendFileSync(sessionFile, zlib.zstdCompressSync(recordBytes(message(6, 'x'.repeat(33000)))))
  for (const [maxChars, current, suggested] of [[undefined, 12000, 24000], ['20000', 20000, 32000], [32000, 32000, null]]) {
    const args = { session: shortId, seq: 6, maxChars }
    const page = await read.execute(args)
    const hint = read.output.render(args, page)[0].text.split('\n').at(-1)
    const numbers = hint.match(/maxChars（当前 (\d+)，试 (\d+)）$/)
    check(`P2 truncation recommendation at ${current}`, page.records[0]?.truncated &&
      (suggested === null ? !numbers && /已到上限，改用 kind 或缩短范围$/.test(hint)
        : Number(numbers?.[1]) === current && Number(numbers?.[2]) === suggested && suggested <= 32000), hint)
  }

  for (const [limit, suggested] of [['1', 3], [undefined, 25], [21, 50], [50, null]]) {
    const hint = grep.output.render({ limit }, viaShort)[0].text.split('\n').at(-1)
    const numbers = hint.match(/当前 limit (\d+)，试 (\d+)。$/)
    check(`P2 grep limit recommendation at ${limit ?? 10}`, viaShort.more === 'yes' &&
      (suggested === null ? !numbers && /当前 limit 50 已到上限/.test(hint)
        : Number(numbers?.[1]) === Number(limit ?? 10) && Number(numbers?.[2]) === suggested), hint)
  }
} finally {
  delete process.env.DSH_HOME
  fs.rmSync(sandbox, { recursive: true, force: true })
}

if (failures.length === 0) {
  console.log(`✓ all ${passed} checks passed`)
  process.exit(0)
}
console.error(`✗ ${failures.length} failed (${passed} passed):`)
for (const f of failures) console.error(`  - ${f}`)
process.exit(1)
