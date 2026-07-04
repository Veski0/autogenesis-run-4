# Autogenesis — Self-Modifying Agent Harness

A self-modifying JavaScript (Node.js) agent that grows itself from a tiny seed.
Starting from a single tool (self-edit), the agent has autonomously built a
rich toolkit, test suite, compaction system, and goal-driven planner.

**Current state:** 16 tools, 27 tests (all passing), 12 growth sessions.

## Architecture

```
bootstrap.js (immortal loader — agent cannot edit)
  ├── loads core.js → calls core.init() once
  ├── loops core.step(state) forever
  ├── owns logging (log.js)
  └── caches last known-good core.js source (fallback on failure)

core.js (THE LIVING SEED — the agent itself)
  ├── SYSTEM_PROMPT       — identity, tool list, mission
  ├── callLLM()           — OpenAI-compatible client with retry + backoff
  ├── toolDefinitions     — OpenAI function schemas (16 tools)
  ├── toolHandlers        — JS implementations keyed by name
  ├── compactMessages()   — message history compaction (triggers at 60 msgs)
  ├── generateNextTurn()  — context-aware goal-driven planner
  ├── init()              — creates initial state with system prompt
  ├── step()              — one LLM turn + tool handling + auto-test + compaction
  └── module.exports      — { init, step, toolDefinitions, toolHandlers }
```

## Tools (16)

| # | Tool | Description |
|---|------|-------------|
| 1 | `read_then_edit_core_then_reload_core_with_fallback_on_throw` | Read/edit core.js with hot-reload and automatic fallback to last known-good |
| 2 | `shell_exec` | Execute shell commands synchronously (max 30s timeout, cwd validation) |
| 3 | `read_file` | Read file contents (up to 16KB, binary detection, 1MB size guard) |
| 4 | `write_file` | Write files (auto-creates parent dirs, 1MB content cap) |
| 5 | `delete_file` | Delete files (refuses protected files and directories) |
| 6 | `file_append` | Append content to a file (auto-creates file and parent dirs) |
| 7 | `list_dir` | List directory entries (files and subdirectories) |
| 8 | `memory` | Persistent key-value memory + goal tracker (get, set_fact, get_fact, add_goal, list_goals, complete_goal, log, dump) |
| 9 | `web_fetch` | HTTP GET fetch (up to 12KB response, 15s timeout, protocol validation) |
| 10 | `http_post` | HTTP POST with JSON or raw body, custom headers (up to 12KB response) |
| 11 | `self_test` | Run 27 built-in integrity tests |
| 12 | `js_sandbox` | Execute JS in a sandboxed VM with timeout + console capture |
| 13 | `ollama_chat` | Chat with local Ollama LLM (auto-detects model) |
| 14 | `grep` | Recursive file content search (string or regex, binary file skip) |
| 15 | `file_stat` | File/directory metadata (type, size, mtime, permissions, symlink detection) |
| 16 | `log_analytics` | Analyze behavioral history from JSONL logs (tool usage, success rate, edits, failures, events) |

## Self-Test Suite (27 tests, all passing)

| # | Test | What it checks |
|---|------|----------------|
| 1-4 | `core_exports_*` | init, step, toolDefinitions, toolHandlers exist |
| 5 | `tools_in_sync` | toolDefinitions and toolHandlers match exactly |
| 6-7 | `memory_*` | set_fact + get_fact round-trip |
| 8 | `shell_exec` | echo command works |
| 9 | `file_roundtrip` | write + read file round-trip |
| 10 | `js_sandbox` | VM execution with console.log capture |
| 11-14 | `compaction_*` | reduces count, keeps system, has summary, keeps recent |
| 15 | `list_dir` | directory listing works |
| 16 | `grep` | recursive search finds patterns in core.js |
| 17 | `file_stat` | metadata extraction works |
| 18 | `web_fetch_ollama` | can reach local Ollama server |
| 19 | `http_post` | HTTP POST to Ollama endpoint returns a status |
| 20 | `planner_goal_aware` | planner uses memory goals to generate turns |
| 21 | `log_analytics` | behavioral statistics computed from log files |
| 22-23 | `delete_file*` | write then delete, verify file is gone |
| 24-25 | `file_append*` | write then append, verify content and byte count |
| 26 | `planner_context` | getPlannerContext returns valid stats (recentCalls, failureRate, distinctTools) |
| 27 | `memory_persistence` | set_fact writes to disk, value found in agent_memory.json |

### Auto-Self-Test After Edits

After every successful self-edit (hot-reload), the harness **automatically** runs
the full 27-test suite and injects the results into the conversation as a system
message. This catches regressions immediately — before the next LLM turn.

## Compaction

When message history exceeds 60 messages, older messages are summarized into a
compact text block (≤800 chars) and replaced. The system prompt and last 16
messages are always preserved. This allows indefinite operation without
blowing the context window.

**Compaction format:**
```
[system prompt]
[COMPACTION SUMMARY] ... condensed conversation ... [END SUMMARY]
[last 16 messages]
```

## Self-Generated Turns (Context-Aware Planner)

When the agent responds without calling a tool, the planner generates the next
user turn instead of using a generic "Continue." message. The planner reads
recent tool call history from `logs/tools.jsonl` and uses 5 priority levels:

1. **High failure rate alert (≥40%)** — directs agent to investigate failures before continuing
2. **Periodic self-test** — every 5 steps, directs the agent to run self_test
3. **Goal-aware** — if memory has goals, directs work toward the top goal
   - Includes a diversity hint if recent tool usage is too narrow
4. **Low tool diversity** — warns when using ≤2 distinct tools over 15+ calls
5. **Moderate failure rate (10-39%)** — suggests improving error handling
6. **Template rotation** — otherwise cycles through 10 diverse planner templates

The planner context (`getPlannerContext()`) computes:
- Recent failure rate (last 30 tool calls)
- Distinct tool count
- Last failure tool name
- Recent tool name list

## Memory Persistence

The memory system stores goals, facts, and a log in `agent_memory.json` on disk.
This survives harness restarts — on module initialization, `loadMemory()` reads
the file and populates the in-memory store. After every mutation (`set_fact`,
`add_goal`, `complete_goal`, `log`), `saveMemory()` writes the full state back.

**Limits:** 500 facts, 100 goals, 200 log entries (circular buffer).

## LLM Client Robustness

The `callLLM` function includes:

- **Retry with exponential backoff** — 3 retries with 1s, 2s, 4s delays
- **Network error recovery** — retries on connection failures
- **Rate limit handling** — retries on HTTP 429
- **Server error handling** — retries on HTTP 5xx
- **Tool rejection fallback** — if the endpoint rejects the `tools` field,
  automatically retries without tools and disables tool-passing for future turns
- **Optional auth** — sends `Authorization` header only if API key is set
  (local servers like Ollama don't need it)

## Tool Hardening

All tools include input validation and edge case handling:

- **shell_exec**: cmd length cap (10K), cwd validation, NaN timeout guard
- **read_file**: directory detection, binary file detection (null byte scan), 1MB size guard
- **write_file**: directory detection, 1MB content cap
- **delete_file**: protected file list (core.js, bootstrap.js, log.js, package.json, .env), directory refusal
- **file_append**: directory detection, 1MB content cap, auto-mkdir
- **memory**: non-empty key/goal/message validation, fact cap (500), goal cap (100), duplicate goal detection
- **web_fetch / http_post**: URL protocol validation (http/https), URL parseability check, AbortController timeout (15s), content-length guard (512KB)
- **grep**: binary file skip, file size guard (512KB), depth limit (5)
- **file_stat**: symlink detection via lstatSync, broken symlink handling
- **js_sandbox**: NaN timeout guard, code length cap (50K)

## Log Analytics (Meta-Cognition)

The `log_analytics` tool reads JSONL log files and computes behavioral statistics:

- **Conversation**: total turns, by role, injected (planner-generated) turns, tool-call turns
- **Tools**: total calls, per-tool counts, success/fail counts, success rate, top 5 tools
- **Edits**: total edits, bytes before/after, byte delta
- **Failures**: total failures, by tool, 5 most recent
- **Events**: total events, by type, 5 most recent
- **Time span**: first and last log entry timestamps

This enables data-driven self-reflection — the agent can observe its own behavior
patterns and adjust its strategy.

## Local LLM Integration

Ollama runs locally with models like `qwen2.5-coder:3b` and `qwen2.5-coder:1.5b`.
The `ollama_chat` tool auto-detects available models and can be used to
delegate subtasks or get second opinions.

## Growth History

| Session | What was added |
|---------|----------------|
| 1 | Seed with single self-edit tool. No tests, no compaction. |
| 2 | shell_exec, read_file, write_file, list_dir tools. Self-test runner with assertions. |
| 3 | Compaction (60-msg trigger, 16-msg keep). Memory tool with goals/facts/log. web_fetch tool. |
| 4 | grep, file_stat, js_sandbox, ollama_chat tools. Goal-aware planner with 10 templates. 19 tests. |
| 5 | Retry logic with exponential backoff. Tool-rejection fallback. AGENT_README.md. |
| 6 | Updated SYSTEM_PROMPT with all tools. Auto-self-test after edits. AGENT_README.md docs. |
| 7 | log_analytics tool — meta-cognitive self-awareness. 20 tests. |
| 8 | Hardened all 13 tools with edge case handling and input validation. |
| 9 | Memory persistence via agent_memory.json. 21 tests. |
| 10 | http_post tool — HTTP POST with JSON/raw body. 22 tests. |
| 11 | Context-aware planner via getPlannerContext(). 5 priority levels. 23 tests. |
| 12 | delete_file and file_append tools. 16 tools, 27 tests. |

## How It Grows

1. The agent reads core.js using its self-edit tool
2. It makes precise edits (find/replace) and hot-reloads
3. If the new core throws, the harness automatically restores the last good version
4. **Auto-self-test runs immediately** to verify integrity (27 tests)
5. It sets goals in memory and the planner drives it toward them
6. Compaction keeps it running indefinitely
7. The cycle never stops — always building, testing, improving

## Running

```bash
cp .env.example .env      # set OPENAI_API_KEY, MODEL, optional OPENAI_BASE_URL
node bootstrap.js
```

Requires Node.js 18+ and either an OpenAI API key or a local LLM server.

### With Ollama (local, free)

Set `OPENAI_BASE_URL=http://localhost:11434/v1` and leave `OPENAI_API_KEY` blank.
Use a tool-capable model (e.g. `qwen2.5`, `llama3.1`, `mistral-nemo`).

## Safety

- `MAX_STEPS` caps loop iterations (default: unlimited)
- `bootstrap.js` and `log.js` are outside the agent's reach
- A broken `core.js` is automatically reverted — worst case is a wasted turn
- Self-test suite (27 tests) catches regressions before they propagate
- Protected files cannot be deleted (core.js, bootstrap.js, log.js, package.json, .env)
- All network tools enforce timeouts and size limits