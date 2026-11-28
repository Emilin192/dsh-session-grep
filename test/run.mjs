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
  check('session_read.seq is integer', read.parameters.seq?.type === 'integer')
  check('session_read.seqFrom is integer', read.parameters.seqFrom?.type === 'integer')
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
