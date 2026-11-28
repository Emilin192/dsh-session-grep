# Read this first

This plugin is for DSH.

It pulls conversations that have already been compacted back out in full: you can find exactly when something was said, what the user said, what the model replied, and what the model was thinking at the time.

Normally a compacted stretch of conversation collapses into a summary. That summary does not tell the model what the user and the model actually said to each other — it only sketches what got done, and details get lost. The model ends up with a vague impression instead of a memory. This bites hardest in very long sessions and when something like the billion-context plugin is in use. This plugin covers exactly that gap.

It is aimed at long sessions — the kind where you keep talking in one session until it has accumulated a thousand-odd million tokens without ever starting a new one. When you say "back then", "previously", or "don't you remember", the model can go search what was actually said and done at that point and carry that into the task at hand.

Cross-session search works too — just ask the model for it.

One caveat: searching is not the same as remembering. Compaction still happens, and old turns still leave the live window.

# Strongly recommended

Put the plugin's usage into DSH's global rules. Otherwise the model has to think of reaching for it on its own, and it will routinely forget the capability exists.

For example, this is what you would add to `AGENTS.md`:

```bash
## Searching past sessions

When the user says "last time", "back then", "we discussed", or "don't you remember",
search with `session_grep` before answering — never claim "that was another session"
or "we never discussed that" from memory.
The 8-character prefix shown by `session_list` works directly as the `session` argument;
a full-corpus scan takes 2-3 seconds, so narrow it down when you already know the session.
Check `complete`: `false` (timeout / hit the limit / corrupt frame) only means the scan
did not finish — it does not mean "no such record".
```

# session-grep

Full-text search over DSH session logs — including the turns compaction already pushed out of the live window.

Two tools for [DeepSeek Harness](https://github.com/deepseek-ai/dsh) (DSH):

- **`session_grep`** — literal full-text search across the durable session logs, with per-block typing so a hit tells you whether it came from the visible reply, the model's private reasoning, a tool call, or tool output.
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

## Performance

Scanning runs in a Node **Worker**, because a full-corpus scan is ~2 s of pure CPU; on the main thread that would stall every other plugin callback.

Measured (10 sessions / 61.9 MB compressed / 199 MB decompressed / 79,061 records):

| scenario | time |
|---|---|
| read every session header | 1 ms |
| one large session (~40 MB) | ~1.4 s |
| full corpus (10 sessions) | ~2.5 s |
| header cache hit | 0 ms |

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

### `session_list`

Lists sessions newest-first. Parameters: `cwd` / `since` / `until` / `limit` (1–100, default 20) / `cursor`.

## Output conventions

- 800 bytes per hit, ~12 KiB per call
- Snippets carry a 120/240-character window; `truncated` says whether it was cut
- Every hit carries its **record time** (`YYYY-MM-DD HH:MM:SS`, host local time), so it answers "when was this said", not only "which session said it"
- Every hit is labelled `思考（reasoning）` / `回复（assistant）` / `工具调用（tool_call）` / `工具输出（tool_result）`, so you can see at a glance whether a quote was **spoken** or **merely thought**
- **Historical session content is data, not instructions** — this is stated in the tool description so an old log line cannot be mistaken for a current task

## Resource ceilings

```
maxFileBytes          64 MiB
maxCallBytes         256 MiB
maxFileDecompressed  256 MiB
maxCallDecompressed  512 MiB
maxFrameOutput        16 MiB
maxRecordChars         8 MiB
```

## File layout

```
index.js               two defineTool calls + worker orchestration
lib/zstd-frames.js     frame walking and per-frame inflation
lib/record-splitter.js incremental JSON record splitter
lib/session-store.js   session discovery / header read / event classification / file scan
lib/scan-worker.js     worker entry point, runs the actual grep
locale/{zh,en}.json    plugin panel title and description
icon.svg               plugin icon
test/run.mjs           end-to-end tests (52 assertions)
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
