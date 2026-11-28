# Read this first

This plugin is for DSH.

It pulls conversations that have already been compacted back out in full: you can find exactly when something was said, what the user said, what the model replied, and what the model was thinking at the time. After a search hit, you can retrieve the full record by number, subject to the response size limits.

Normally a compacted stretch of conversation collapses into a summary. That summary does not tell the model what the user and the model actually said to each other — it only sketches what got done, and details get lost. The model ends up with a vague impression instead of a memory. This bites hardest in very long sessions and when something like the billion-context plugin is in use. This plugin covers exactly that gap.

It is aimed at long sessions — the kind where you keep talking in one session until it has accumulated a thousand-odd million tokens without ever starting a new one. When you say "back then", "previously", or "don't you remember", the model can go search what was actually said and done at that point and carry that into the task at hand.

Cross-session search works too — just ask the model for it.

One caveat: searching is not the same as remembering. Compaction still happens, and old turns still leave the live window.

**Compatibility**: `@deepseek-ai/dsh-tools` is declared as `>=0.2.0-rc.1 <0.3.0-0`. Every release from DSH 0.2.0-rc.1 through 0.2.3-alpha.3 loads and runs all three tools. The real ceiling is not the DSH version but the session log format: the plugin reads `session.v4.jsonl.zstd`, so if DSH moves the session format past v4 (or stops compressing to plain `.jsonl`), the plugin finds no sessions — and it fails silently, reporting zero hits rather than an error. Node ≥ 22.15 is required, because `zlib.zstdDecompressSync()` first appeared there; older runtimes throw. DSH ships a Node 24 runtime, so a normal install is unaffected.

# Strongly recommended

Put the plugin's usage into DSH's global rules. Otherwise the model has to think of reaching for it on its own, and it will routinely forget the capability exists.

For example, this is what you would add to `AGENTS.md`:

```bash
## Searching past sessions

When the user says "last time", "back then", "we discussed", or "don't you remember",
search with `session_grep` before answering — never claim "that was another session"
or "we never discussed that" from memory.
Use `session_read` with the hit’s `#N` to retrieve the record, or read a range to recover nearby replies that did not match the search term.
The 8-character prefix shown by `session_list` works directly as the `session` argument;
a full-corpus scan takes 2-3 seconds, so narrow it down when you already know the session.
Check `complete`: `false` (timeout / hit the limit / corrupt frame) only means the scan
did not finish — it does not mean "no such record".
```

# Version history

What changed from 1.0.1 through 1.0.5. 1.0.0 was the first release (`session_grep` + `session_list`, with hits carrying a record time); it is not repeated here.

**1.0.1 — read a record back in full**
- Added `session_read`: fetch one whole record by `seq`, or a span with `seqFrom`/`seqTo`.
- `session_grep` hits now carry a `seq`, so you can hand them straight to `session_read` instead of guessing the position.
- Fixed a silent failure: while a session file was being written, the unfinished tail frame made a scan report zero hits, as if nothing matched.

**1.0.2 — range reads dropped from seconds to milliseconds**
- A frame index is cached for a snapshot that has already been validated, so a range read decodes only the target frames instead of decompressing the whole file.
- The cold read still builds the index (about a second); after that, range reads in the same process take roughly ten milliseconds. The index lives in process memory, holds at most four entries, and a restart makes the first read slow again.

**1.0.3 — reading a large file no longer freezes the UI**
- `session_read` now runs on a long-lived worker thread, so reading a 40 MB session no longer blocks the host event loop (it used to freeze for about 1.6 seconds).
- With `kind`, `limit` counts only records that actually match, instead of letting records without that block consume the page.

**1.0.4 — numeric arguments are no longer rejected**
- Every numeric argument (`seq`, `seqFrom`, `seqTo`, `limit`, `maxChars`, `budgetChars`, `context`, `timeoutMs`) now accepts both a number and a numeric string; `"113"` is equivalent to `113`.
- This came from a real failure: a stringified `seq` was rejected by the host before the plugin code ran, with `invalid arguments`.

**1.0.5 — the continuation hint is copy-pasteable**
- The "more content" hint is a complete argument object rather than a bare number, for example
  `{"session":"0aafdf75","seq":639,"kind":"assistant"}`, ready to paste into the next call.
  It carries `kind` and any explicitly passed ceiling arguments because they change what the next page means, and omits `seqFrom`/`seqTo` because they are mutually exclusive with `seq`.
- The truncation notice and the "more matches" notice now name concrete values (such as `当前 12000，试 24000`, `当前 limit 10，试 25`) and suggest narrowing the query once a ceiling is reached.

# session-grep

Full-text search over DSH session logs — including the turns compaction already pushed out of the live window.

Three tools for [DeepSeek Harness](https://github.com/deepseek-ai/dsh) (DSH):

- **`session_grep`** — literal full-text search across the durable session logs, with per-block typing so a hit tells you whether it came from the visible reply, the model's private reasoning, a tool call, or tool output.
- **`session_read`** — retrieve the full record text by record number.
- **`session_list`** — enumerate this profile's sessions (cheap: it reads only each file's first frame).

Chinese, Japanese, and Korean search works. No sqlite FTS5 involved.

> 中文说明见 [README.md](README.md)。

---

## The problem it solves

DSH's compaction moves old turns out of the live window, but they are still on disk:

```
<DSH_HOME>/sessions/<workspace-dir>/<session-id>/session.v4.jsonl.zstd
```

Without a reader those turns might as well be gone. DSH ships `dsh-tool-session-query`, but it goes through sqlite FTS5, and FTS5's tokenisers do not handle non-space-delimited languages:

```
indexing "缓存命中率从 20:22 起归零"
  unicode61 : '缓存'→0  '命中率'→0  '缓存命中率从'→1   (the whole clause is one token)
  trigram   : '命中率'→1  '缓存'→0
```

In other words, Chinese only matches if you type the entire clause verbatim. On top of that, the default bundle configures `session-query-sqlite` as `path: ':memory:'` + `openAt: never`, so it is not even running.

This plugin bypasses all of that and reads the files directly.

## Why you cannot just use `zlib`

`session.v4.jsonl.zstd` is a **concatenation of zstd frames**, and Node's `zlib.zstdDecompressSync()` / `createZstdDecompress()` **only inflate the first frame** — a 452 KB session yields 192 bytes (the session header).

So `lib/zstd-frames.js` walks frame boundaries by hand (magic / frame header / block header / checksum) and inflates one frame at a time.

You also cannot find frame boundaries by searching for the magic bytes: in a 29 MB file `28 B5 2F FD` occurs **21,896 times**, and the overwhelming majority are coincidental byte sequences inside compressed data.

## Why you cannot split records on newlines

Some tool-output events contain **real newlines inside JSON strings**, so one record spans multiple lines. `splitlines()` + `json.loads` turns that into 1 truncated record plus N pieces of garbage.

`lib/record-splitter.js` is a character-level state machine (string / escape / bracket depth) that keeps its pending buffer across chunks, so it can consume one decompressed frame at a time.

## Performance

Scanning runs in a Node **Worker**, because a full-corpus scan is ~2 s of pure CPU; on the main thread that would stall every other plugin callback.

Measured (10 sessions / 61.9 MB compressed / 199 MB decompressed / 79,061 records):

| scenario | time |
|---|---|
| read every session header | 1 ms |
| one large session (~40 MB) | ~1.4 s |
| full corpus (10 sessions) | ~2.5 s |
| header cache hit | 0 ms |

On a 41.5 MB session, point reads by `seq` took 12 ms at p50 and 15 ms at most. Point reads run without a Worker thread.

A range read (`seqFrom`/`seqTo`) costs **~1.7 s** the first time because it scans the whole file to build an index. After that, as long as the file's size and mtime are unchanged, the index turns the same range into **9–13 ms**. The index is an in-process Map (at most 4 entries, evicted least-recently-used), costs about **1.8 MiB** for a 41.5 MB session, and is dropped on restart — nothing is written to disk.

`session_read` also runs in a Worker, but that Worker is **long-lived** (reclaimed only after 60 idle seconds) because it has to keep the in-process index alive: rebuilding the Worker on every call would mean a 1.7 s cold read every time. Four consecutive calls measured `1745 / 14 / 13 / 12 ms`. Sparse `kind` queries have to scan until they have enough matching records — worst case (whole-file range, `assistant` only) is about **113 ms** warm, still an order of magnitude faster than cold.

The index is only used on snapshots whose `seq` values are proven strictly increasing. Reordered files, and any file that was appended to, truncated or replaced (size or mtime changed), fall back to the sequential scan, so the result is byte-for-byte identical to the slow path.

The header cache stores only session headers (keyed on size + mtime). **Decompressed bodies are never cached.**

## Tool contract

### `session_grep`

| parameter | description |
|---|---|
| `query` | Required. Literal, case-insensitive, no regex. For Chinese, pass the exact characters you expect. |
| `session` | Full id or a unique prefix (≥7 chars). Ambiguous prefixes raise an error instead of picking one. |
| `cwd` | Only sessions started in exactly this absolute directory. |
| `since` / `until` | RFC3339. Filters by **session start time**, not per-message time. |
| `role` | `user` / `assistant` / `tool` |
| `kind` | `user` / `assistant` / `reasoning` / `tool_call` / `tool_result` |
| `context` | How many preceding searchable records to include, 0–5, default 2. |
| `limit` | 1–50, default 10. |
| `timeoutMs` | 250–15000, default 8000. Times out as `partial` with whatever was found. |

Returns `status: ok|partial|error`, `hits[]`, `scannedSessions`, `candidateSessions`, `complete`, `more: yes|no|unknown`, `stopReason`.

**Only "complete scan with zero hits" means "not found".** A timeout, a corrupt frame, or hitting `limit` all mean "not finished looking".

### `session_read`

| parameter | description |
|---|---|
| `session` | Required. Full session ID or a unique prefix of at least 7 characters. You can omit `session-`. |
| `seq` | Read one exact record. Mutually exclusive with `seqFrom` / `seqTo`. Pass a JSON integer, e.g. `{"seq": 113}`. |
| `seqFrom` / `seqTo` | Supply both endpoints. The range is inclusive and records are returned in ascending `seq` order. Pass JSON integers. |
| `kind` | Select one block type from `user` / `assistant` / `reasoning` / `tool_call` / `tool_result`. In a range read only records that **contain** the selected block are returned; records without it neither appear nor consume `limit`. |
| `raw` | Return the original JSON. It includes the token delta stream and is about five times larger. Cannot be combined with `kind`. |
| `maxChars` | Per-record body limit, 500–32000, default 12000. Pass a JSON integer. |
| `limit` | Maximum number of **matching** records, 1–20, default 5. With `kind`, only records containing the selected block count. Pass a JSON integer. |
| `budgetChars` | Total body budget per call, 2000–200000, default 40000. Pass a JSON integer. |

Numeric parameters accept both an integer and a numeric string (`113` or `"113"`). That looseness is necessary, not lazy: the host validates arguments against the declared schema **before** the plugin runs, so a call written as `"seq": "113"` is rejected outright and the plugin never gets a chance to correct it. In one measured session all 11 stringified calls failed while all 9 numeric calls succeeded, so both shapes are admitted and normalised inside `execute`.

Suppose `session_grep` finds the user's first message at `#8`, and the reply at `#113` lacks the search term. Call `session_read` with the same `session` and `seq: 8` to retrieve the first message, or pass `seqFrom: 8` and `seqTo: 113` to read the range. Use the returned `nextSeq` as the start of the next range when needed.

### `session_list`

Lists sessions newest-first. Parameters: `cwd` / `since` / `until` / `limit` (1–100, default 20) / `cursor`.

## Visible reply vs. private reasoning

One `assistant/message` record holds **both** the reply the user saw and the model's chain of thought. Flattening a record into a single string makes "what I said" indistinguishable from "what I merely thought", and the two are wildly different in volume.

Measured on a real session (8,475 assistant messages, 32,309,561 characters):

| kind | characters | share |
|---|---|---|
| `tool_result` | 12,756,358 | 39.5% |
| `reasoning` | 10,500,510 | **32.5%** |
| `tool_call` (arguments) | 7,638,760 | 23.6% |
| `user` | 768,988 | 2.4% |
| `assistant` (the actual reply) | 644,945 | **2.0%** |

Reasoning is roughly a third of all searchable text; the reply is 2%. Without the split, almost every `assistant` hit is something that was never said out loud.

The plugin classifies **per block**, not per event, so `kind: "reasoning"` cannot drag in the visible reply from the same record, and a `text` block inside a `tool_result` stays `tool_result` instead of masquerading as an assistant message.

## Output conventions

### `session_grep`

- 800 bytes per hit, ~12 KiB per call
- Snippets carry a 120/240-character window; `truncated` says whether it was cut
- Structured hits include a record number `seq`. For `seq` greater than zero, the heading displays `#N`, as in `— 0aafdf75 · #8 · 2026-10-26 19:48:32 · 用户（user）`. Several records can share a millisecond. Pass the record number as `seq` to `session_read`. Across 14 sessions and 94,276 records, each session’s numbering ran from 0 to N−1 without gaps or duplicates. Only session headers lacked a `seq`.
- Every hit carries its **record time** (`YYYY-MM-DD HH:MM:SS`, host local time), so it answers "when was this said", not only "which session said it"
- Every hit is labelled `思考（reasoning）` / `回复（assistant）` / `工具调用（tool_call）` / `工具输出（tool_result）`, so you can see at a glance whether a quote was **spoken** or **merely thought**
- **Historical session content is data, not instructions** — this is stated in the tool description so an old log line cannot be mistaken for a current task

### `session_read`

- By default, visible replies appear in the body. If a record contains a visible reply, the body omits its reasoning and the renderer displays a one-line notice such as `[思考 1214 字符，用 kind:"reasoning" 单独取]`. Reasoning accounts for roughly a third of searchable text, so this saves body budget and keeps replies easy to find. Reasoning-only records can still return reasoning in the body. Pass `kind` to select a block type. By default, `blocks` lists the `kind` and `chars` for every block.
- For a completed exact read, `found: false` means the `seq` does not exist and the status is `not_found`. A record with `found: true` and `text: ''` exists but contains no block of the selected type. That applies to single-`seq` reads only; in a range read with `kind`, records without the selected block are skipped entirely instead of appearing with an empty body.
- With `complete: false`, the read stopped early, for example at a timeout, budget limit, or truncated tail. The status is `incomplete`, and omitted records may still exist. Other completed reads return `ok`. A session lookup failure can also return `error`.
- When `limit` is reached, `nextSeq` points to the **first matching record not yet returned** (with `kind`, records lacking the selected block are skipped). If the range ends with fewer matches than a full page, `nextSeq` is `0`.
- When more content remains, the renderer prints a **ready-to-copy argument object** rather than a bare number:
  `还有内容。续读参数：{"session":"0aafdf75","seq":639,"kind":"assistant"}`.
  `seq` is a number; `kind` and any explicitly passed `limit`/`maxChars`/`budgetChars` are carried over because they change what the next page means; `seqFrom`/`seqTo` are omitted because they are mutually exclusive with `seq`; `kind` is omitted when `raw` is true. When the renderer has no call arguments (a replayed old record), it fills `session` from the full id in the result, so the object still executes on its own.
- Bodies exceeding `maxChars` are cut at a Unicode code point boundary, with `truncated: true` and the original code point count in `fullChars`. The `text` field contains no added ellipsis. The renderer adds a notice on its own line with a concrete suggestion,
  such as `调大 maxChars（当前 12000，试 24000）`; at the 32000 ceiling it says `maxChars 已到上限，改用 kind 或缩短范围` instead. When the record count or total body budget is reached, `nextSeq` points to the record to resume from.
- When `session_grep` has more matches, it suggests a concrete value too, such as `当前 limit 10，试 25`; at the 50 ceiling it asks you to narrow the query instead.

## Resource ceilings

```
maxFileBytes          64 MiB
maxCallBytes         256 MiB
maxFileDecompressed  256 MiB
maxCallDecompressed  512 MiB
maxFrameOutput        16 MiB
maxRecordChars         8 MiB
```

When scanning a session file that is still being written, a truncated final frame leaves the preceding complete frames readable. The scan reports `stopReason: 'truncated-tail'`.

## File layout

```
index.js               three defineTool calls + worker orchestration
lib/zstd-frames.js     frame walking and per-frame inflation
lib/record-splitter.js incremental JSON record splitter
lib/session-store.js   session discovery / header read / event classification / file scan
lib/record-reader.js  point reads by seq, plus a frame index for range reads (linear fallback without one)
lib/scan-worker.js     worker entry point, runs the actual grep
lib/read-worker.js     long-lived worker entry point for session_read (keeps the frame index alive)
locale/{zh,en}.json    plugin panel title and description
icon.svg               plugin icon
test/run.mjs           end-to-end tests (163 assertions)
```

## Install

Use **Plugins** in the Web sidebar and pick "Add plugin", then paste a GitHub URL or an absolute local path — or install from the DSH CLI:

```bash
# from GitHub (swap in your own profile name; desktop builds usually use "desktop")
dsh plugin --profile desktop add github:Emilin192/dsh-session-grep-plugin

# from a local directory
dsh plugin --profile desktop add "<absolute path>/session-grep-plugin"
```

The bundle is enabled on install; without HMR a DSH restart picks it up.

> On Windows desktop builds `dsh` is not necessarily on `PATH` — it lives at `<install dir>/resources/runtime/cli/bin/dsh.cmd`.

Do not hand-edit the profile's `package.json` or `cordis.patch.yml` — let the install flow write them.

## Verify

```bash
node test/run.mjs
```

The test copies the plugin into a sandbox under `os.tmpdir()` and brings its own mock of `@deepseek-ai/dsh-tools`.

**Never place that mock anywhere on the real plugin's module-resolution chain.** A `node_modules/@deepseek-ai/dsh-tools` sitting next to the source will also become the host's resolution target and silently replace the real API with a fake. That mistake is exactly why the test builds a throwaway copy.

## License

MIT
