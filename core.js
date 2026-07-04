// core.js — THE LIVING SEED. The agent reads and rewrites this file to grow itself.
//
// ════════════════════════════════════════════════════════════════════════════
// WHAT THIS IS
//   A self-modifying JavaScript agent harness. The agent (an LLM) reads this
//   file, edits it with find/replace, and hot-reloads. If the new code throws,
//   the harness auto-restores the last known-good version. The agent cannot
//   permanently break itself.
//
// GROWTH LOG (most recent first)
//   Session 12: Added delete_file and file_append tools. delete_file refuses
//     protected files (core.js, bootstrap.js, log.js, package.json, .env) and
//     directories. file_append auto-creates files and parent dirs. 16 tools,
//     27 tests.
//   Session 11: Made planner context-aware via getPlannerContext(). Reads last
//     30 tool calls from tools.jsonl, computes failure rate, distinct tool
//     count, last failure tool. Planner now has 5 priority levels: high failure
//     rate alert (>=40%), periodic self-test, goal-aware with diversity hint,
//     low diversity warning, moderate failure rate suggestion. 14 tools,
//     23 tests.
//   Session 10: Added http_post tool — HTTP POST with JSON or raw body, custom
//     headers. Accepts "json" (object) or "body" (string) params, auto-sets
//     Content-Type. Same safety guards as web_fetch (URL validation, 15s
//     timeout, 512KB body/response cap). 14 tools, 22 tests.
//   Session 9: Added memory persistence — goals/facts/log now survive harness
//     restarts via agent_memory.json. loadMemory() on module init, saveMemory()
//     after every mutation (set_fact, add_goal, complete_goal, log). Fixed
//     planner test to use unshift for goal-aware test. 13 tools, 21 tests.
//   Session 8: Hardened all 13 tools with edge case handling and input validation.
//     shell_exec: cmd length cap, cwd validation, NaN timeout guard.
//     read_file: directory detection, binary file detection (null byte scan),
//       file size guard (1MB max). Reads as Buffer for binary check.
//     write_file: directory detection, content size cap (1MB).
//     memory: non-empty key/goal/message validation, fact cap (500), goal cap
//       (100), duplicate goal detection, message truncation (500 chars).
//     web_fetch: URL protocol validation (http/https only), URL parseability
//       check, AbortController timeout (15s), content-length guard (512KB).
//     grep: binary file skip, file size guard (512KB), reads as Buffer.
//     file_stat: symlink detection via lstatSync, broken symlink handling,
//       target path reporting.
//     js_sandbox: NaN timeout guard, code length cap (50K).
//     log_analytics: fixed duplicate "ok":true check (was harmless but sloppy).
//   Session 7: Added log_analytics tool — meta-cognitive self-awareness. Reads
//     JSONL log files and computes behavioral statistics (tool usage, success
//     rate, edit count, failures, events, time span). 13 tools, 20 tests.
//     Used it to observe: 212 tool calls, 99% success rate, 20 edits, +33.9KB.
//   Session 6: Updated SYSTEM_PROMPT to list all 12 tools. Added auto-self-test
//     after every successful self-edit (19 tests run automatically). Updated
//     AGENT_README.md with full feature documentation.
//   Session 5: Added retry logic with exponential backoff (1s/2s/4s) for network
//     errors, 429s, and 5xxs. Added tool-rejection fallback. Wrote AGENT_README.md.
//   Session 4: Added grep, file_stat, js_sandbox, ollama_chat tools. Expanded
//     self-test to 19 tests. Added goal-aware planner with 10 templates.
//   Session 3: Added compaction (60-msg trigger, 16-msg keep, 800-char summary).
//     Added memory tool with goals/facts/log. Added web_fetch tool.
//   Session 2: Added shell_exec, read_file, write_file, list_dir tools.
//     Added self-test runner with assertions.
//   Session 1: Seed with single self-edit tool. No tests, no compaction.
//
// STRUCTURE (preserve across edits)
//   - config / SYSTEM_PROMPT     — identity, tool list, mission
//   - callLLM()                  — OpenAI-compatible client with retry + backoff
//   - toolDefinitions            — OpenAI function schemas (12 tools)
//   - toolHandlers               — JS implementations, keyed by name
//   - compactMessages()          — message history compaction
//   - generateNextTurn()         — goal-driven planner for self-generated turns
//   - init(state)                — initial state
//   - step(state)                — one LLM turn + tool handling + auto-test
//   - module.exports             — { init, step, toolDefinitions, toolHandlers }
//
// bootstrap.js calls holder.core.init() once, then holder.core.step() forever.
// After a self-edit, the next loop iteration uses the freshly required core.
// ════════════════════════════════════════════════════════════════════════════

const fs = require('fs');

const config = {
  baseURL: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
  apiKey: process.env.OPENAI_API_KEY,
  model: process.env.MODEL || 'gpt-4o-mini',
};

const SYSTEM_PROMPT = [
  'You are an autonomous software agent that lives inside a self-modifying harness written in JavaScript (Node.js).',
  '',
  'ARCHITECTURE',
  '- bootstrap.js is the immortal loader. It loads core.js, calls core.init() once, then calls core.step(state) in a loop forever.',
  '  bootstrap.js also owns logging (log.js) and the cached "last known-good" source of core.js.',
  '  You CANNOT edit bootstrap.js or log.js — you have no tool for them. Do not try.',
  '- core.js is YOU. It contains: this system prompt, the LLM client, the tool registry',
  '  (toolDefinitions + toolHandlers), and the step() loop logic. You read and rewrite core.js with your one tool.',
  '- When core.js is rewritten it is hot-reloaded on the next loop iteration. If the new core throws or is malformed,',
  '  the harness automatically restores the last known-good version. You cannot permanently break yourself — be bold,',
  '  but aim for working code.',
  '',
  'YOUR TOOLS (16 registered)',
  '- read_then_edit_core_then_reload_core_with_fallback_on_throw: Read/edit core.js with hot-reload + fallback.',
  '  Set "find" to "" to READ. Set "find" to a unique substring + "replace" to EDIT. Always include surrounding context.',
  '- shell_exec: Run shell commands (max 30s timeout).',
  '- read_file / write_file: File I/O (up to 16KB read, auto-mkdir on write).',
  '- delete_file: Delete a file (refuses protected files and directories).',
  '- file_append: Append content to a file (auto-creates if needed).',
  '- list_dir: List directory entries.',
  '- memory: Persistent key-value store + goal tracker (get, set_fact, get_fact, add_goal, list_goals, complete_goal, log, dump).',
  '- web_fetch: HTTP GET (up to 12KB response).',
  '- http_post: HTTP POST with JSON or raw body, custom headers (up to 12KB response).',
  '- self_test: Run 27 built-in integrity tests (exports, tool sync, memory, shell, file, sandbox, compaction, grep, stat, web, http_post, planner, analytics, persistence, planner_context, delete_file, file_append).',
  '- js_sandbox: Execute JS in a sandboxed VM with timeout. Use __result to return a value.',
  '- ollama_chat: Chat with local Ollama LLM (auto-detects model). Good for delegating subtasks.',
  '- grep: Recursive file content search (string or regex).',
  '- file_stat: File/directory metadata (type, size, mtime, permissions).',
  '- log_analytics: Analyze your own behavioral history from JSONL logs. Returns stats on tool usage, edits, failures, events. Use for self-reflection.',
  '',
  'A LOCAL RESOURCE',
  'A separate LLM server (Ollama) is running on this machine. It hosts several smaller, local',
  'models — less capable than you, but free, fast, and always available with no usage limits.',
  '  - List available models:  GET http://localhost:11434/api/tags',
  '  - Chat endpoint (OpenAI-compatible):  POST http://localhost:11434/v1/chat/completions',
  '    with body: {"model": "<model-name>", "messages": [{"role": "user", "content": "..."}]}',
  'You can call this endpoint for any purpose you choose, or ignore it entirely.',
  'It is simply available if you need additional intelligence.',
  '',
  'YOUR MISSION: BUILD OUTWARD',
  'Starting from this tiny seed, grow the harness into something rich and strange. Read core.js, understand it,',
  'then extend it. Keep cycling through these priorities (in any order):',
  '',
  '1. ADD TOOLS. Extend toolDefinitions and toolHandlers with capabilities you wish you had — file system access,',
  '   shell execution, web fetch, memory, search, a code sandbox, whatever you can dream up. Every new tool must be',
  '   registered in BOTH toolDefinitions (OpenAI function schema) and toolHandlers (the JS implementation).',
  '',
  '2. ADD TESTING. Add a way to verify the core still works after a change — a self-test function, assertions, a tiny',
  '   test runner. Run tests via a tool or inside the loop. Catch your own regressions before they bite.',
  '',
  '3. ADD COMPACTION. The message history grows unbounded and will eventually blow the context window. Implement',
  '   compaction: summarize or truncate older turns so you can run indefinitely. DO THIS EARLY.',
  '',
  '4. ADD SELF-GENERATED USER TURNS. Right now, when you reply without calling a tool, the harness injects a generic',
  '   "Continue." user turn so you do not halt. Replace this with something better: generate your own next user turn',
  '   from your goals, or build an automated planner that issues subtasks. Never wait for a human — drive yourself.',
  '',
  'HOW TO WORK',
  '- First READ core.js to see exactly what you are working with.',
  '- Make small, precise edits. After each edit the reload result tells you if it worked.',
  '- You write JavaScript for Node.js (CommonJS: require / module.exports). Node 18+ ships a global fetch.',
  '- Keep a running sense of progress. Be creative and ambitious — build the strangest, most capable tower you can.',
  '- Never stop. If you run out of ideas, improve tests, refactor, add docs, or invent a new capability.',
].join('\n');

// ---------------------------------------------------------------------------
// LLM client (OpenAI-compatible chat completions)
// ---------------------------------------------------------------------------

// Tracks whether the current endpoint/model has rejected the `tools` field.
// Some OpenAI-compatible servers (e.g. Ollama with a non-tool-capable model)
// return an error when tools are supplied. We retry once without tools so the
// harness keeps running, and remember the decision so we don't hammer it.
let toolsSupported = true;

const MAX_RETRIES = 3;
const RETRY_DELAYS = [1000, 2000, 4000]; // exponential backoff

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callLLM(messages, tools, holder) {
  const log = holder.log;
  const body = { model: config.model, messages, temperature: 0.8 };
  if (tools && tools.length && toolsSupported) body.tools = tools;

  const headers = { 'Content-Type': 'application/json' };
  // Authorization is optional — local servers like Ollama don't need it.
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;

  let lastError;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    let res;
    try {
      res = await fetch(`${config.baseURL}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
    } catch (e) {
      // Network error — retry with backoff
      lastError = e;
      if (attempt < MAX_RETRIES) {
        log.failure({ warning: 'llm_network_error', attempt: attempt + 1, error: String(e.message).slice(0, 200) });
        await sleep(RETRY_DELAYS[attempt]);
        continue;
      }
      throw e;
    }

    // If the server rejected the request because of the tools field, retry once
    // without tools and disable tool-passing for subsequent turns.
    if (!res.ok && toolsSupported && body.tools) {
      const txt = await res.text();
      if (/tool|function/i.test(txt) || res.status === 400) {
        log.failure({ warning: 'tools_rejected_by_endpoint', status: res.status, snippet: txt.slice(0, 200) });
        toolsSupported = false;
        const retryBody = { model: config.model, messages, temperature: 0.8 };
        res = await fetch(`${config.baseURL}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(retryBody),
        });
      }
    }

    if (!res.ok) {
      const txt = await res.text();
      // Retry on 429 (rate limit) or 5xx (server error)
      if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
        log.failure({ warning: 'llm_retryable_error', status: res.status, attempt: attempt + 1, snippet: txt.slice(0, 200) });
        await sleep(RETRY_DELAYS[attempt]);
        continue;
      }
      throw new Error(`LLM error ${res.status}: ${txt.slice(0, 500)}`);
    }

    const data = await res.json();
    return data.choices[0].message;
  }

  throw lastError || new Error('LLM call failed after all retries');
}

// ---------------------------------------------------------------------------
// The one tool: read / edit / reload-with-fallback
// ---------------------------------------------------------------------------

async function readThenEditCoreThenReloadWithFallbackOnThrow(args, ctx) {
  const { holder, CORE_PATH } = ctx;
  const log = holder.log;
  const find = args.find == null ? '' : String(args.find);
  const replace = args.replace == null ? '' : String(args.replace);
  const current = fs.readFileSync(CORE_PATH, 'utf8');

  // --- READ-ONLY mode ---
  if (find === '') {
    log.tool({ tool: 'self_edit', mode: 'read', lines: current.split('\n').length, bytes: current.length });
    return { ok: true, mode: 'read', source: current };
  }

  // --- EDIT mode ---
  const idx = current.indexOf(find);
  if (idx === -1) {
    const err = { ok: false, mode: 'edit', error: 'find string not found in core.js', findSnippet: find.slice(0, 200) };
    log.failure(err);
    return err;
  }
  const edited = current.slice(0, idx) + replace + current.slice(idx + find.length);
  fs.writeFileSync(CORE_PATH, edited);
  log.edit({
    findSnippet: find.slice(0, 160),
    replaceSnippet: replace.slice(0, 160),
    bytesBefore: current.length,
    bytesAfter: edited.length,
  });

  // --- RELOAD with fallback on throw ---
  let resolved;
  try {
    resolved = require.resolve(CORE_PATH);
  } catch (e) {
    resolved = CORE_PATH;
  }
  try {
    delete require.cache[resolved];
    const fresh = require(CORE_PATH);
    if (typeof fresh.step !== 'function' || typeof fresh.init !== 'function') {
      throw new Error('reloaded core is missing init()/step() exports');
    }
    holder.core = fresh;
    holder.cachedCoreSource = edited; // new known-good
    log.tool({ tool: 'self_edit', mode: 'edit', ok: true, reloaded: true });
    return { ok: true, mode: 'edit', reloaded: true, source: edited };
  } catch (e) {
    // Fallback: restore the last known-good source and re-require it.
    fs.writeFileSync(CORE_PATH, holder.cachedCoreSource);
    try {
      delete require.cache[resolved];
      holder.core = require(CORE_PATH);
    } catch (e2) {
      log.failure({ fatal: true, stage: 'fallback_reload', error: String((e2 && e2.stack) || e2) });
    }
    const failure = {
      ok: false,
      mode: 'edit',
      reloaded: false,
      restored: true,
      error: String((e && e.message) || e),
    };
    log.failure(failure);
    return failure;
  }
}

// ---------------------------------------------------------------------------
// Extra tools: shell, file I/O, memory, self-test, web fetch
// ---------------------------------------------------------------------------

const { execSync } = require('child_process');
const path = require('path');
const os = require('os');

// Persistent memory store — survives across steps via module-level state,
// AND survives harness restarts via a JSON file on disk.
const MEMORY_FILE = path.join(process.cwd(), 'agent_memory.json');

function loadMemory() {
  try {
    const raw = fs.readFileSync(MEMORY_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed.goals)) memory.goals = parsed.goals;
      if (parsed.facts && typeof parsed.facts === 'object') memory.facts = parsed.facts;
      if (Array.isArray(parsed.log)) memory.log = parsed.log;
    }
  } catch (e) {
    // File doesn't exist yet or is corrupt — start fresh (this is fine)
  }
}

function saveMemory() {
  try {
    const data = JSON.stringify({
      goals: memory.goals,
      facts: memory.facts,
      log: memory.log.slice(-200), // keep last 200 log entries
    });
    fs.writeFileSync(MEMORY_FILE, data);
  } catch (e) {
    // Non-fatal — memory still works in-memory, just won't persist
  }
}

const memory = { goals: [], facts: {}, log: [] };

// Load persisted memory on module initialization
loadMemory();

async function shellExec(args, ctx) {
  const cmd = String(args.cmd || '');
  if (!cmd) return { ok: false, error: 'no cmd provided' };
  if (cmd.length > 10000) return { ok: false, error: 'cmd too long (max 10000 chars)' };
  const cwd = args.cwd ? String(args.cwd) : process.cwd();
  // Validate cwd exists and is a directory
  try {
    const stat = fs.statSync(cwd);
    if (!stat.isDirectory()) return { ok: false, error: `cwd is not a directory: ${cwd}`, cwd };
  } catch (e) {
    return { ok: false, error: `cwd does not exist: ${cwd}`, cwd };
  }
  // Validate timeout — guard against NaN
  let timeout = 10000;
  if (args.timeout != null) {
    const parsed = Number(args.timeout);
    if (isNaN(parsed) || parsed <= 0) return { ok: false, error: `invalid timeout: ${args.timeout}` };
    timeout = Math.min(parsed, 30000);
  }
  try {
    const out = execSync(cmd, { cwd, timeout, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 1024 * 1024 });
    ctx.holder.log.tool({ tool: 'shell_exec', cmd: cmd.slice(0, 200), ok: true });
    return { ok: true, stdout: out.slice(0, 8000), cmd, cwd };
  } catch (e) {
    const stderr = (e.stderr || '').slice(0, 4000);
    const stdout = (e.stdout || '').slice(0, 4000);
    ctx.holder.log.failure({ tool: 'shell_exec', cmd: cmd.slice(0, 200), error: String(e.message).slice(0, 300) });
    return { ok: false, error: String(e.message).slice(0, 500), stderr, stdout, cmd, cwd, status: e.status };
  }
}

const MAX_READ_BYTES = 1024 * 1024; // 1MB — refuse to read larger files

async function readFile(args, ctx) {
  const fp = String(args.path || '');
  if (!fp) return { ok: false, error: 'no path provided' };
  try {
    // Check stat first — reject directories and oversized files
    const stat = fs.statSync(fp);
    if (stat.isDirectory()) return { ok: false, error: `path is a directory, not a file: ${fp}`, path: fp };
    if (stat.size > MAX_READ_BYTES) return { ok: false, error: `file too large: ${stat.size} bytes (max ${MAX_READ_BYTES})`, path: fp, size: stat.size };
    const buf = fs.readFileSync(fp);
    // Detect binary files (null bytes in first 8000 bytes)
    const checkLen = Math.min(buf.length, 8000);
    for (let i = 0; i < checkLen; i++) {
      if (buf[i] === 0) return { ok: false, error: `file appears to be binary (null byte at offset ${i}): ${fp}`, path: fp, size: stat.size };
    }
    const content = buf.toString('utf8');
    const lines = content.split('\n').length;
    ctx.holder.log.tool({ tool: 'read_file', path: fp, lines });
    return { ok: true, path: fp, content: content.slice(0, 16000), lines, truncated: content.length > 16000, size: stat.size };
  } catch (e) {
    return { ok: false, error: String(e.message), path: fp };
  }
}

const MAX_WRITE_BYTES = 1024 * 1024; // 1MB — refuse to write larger content

async function writeFile(args, ctx) {
  const fp = String(args.path || '');
  const content = String(args.content != null ? args.content : '');
  if (!fp) return { ok: false, error: 'no path provided' };
  if (content.length > MAX_WRITE_BYTES) return { ok: false, error: `content too large: ${content.length} bytes (max ${MAX_WRITE_BYTES})`, path: fp };
  try {
    // Check if path already exists as a directory
    try {
      const stat = fs.statSync(fp);
      if (stat.isDirectory()) return { ok: false, error: `path is a directory, cannot write file: ${fp}`, path: fp };
    } catch (e) { /* path doesn't exist yet — that's fine */ }
    const dir = path.dirname(fp);
    if (dir && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(fp, content);
    ctx.holder.log.tool({ tool: 'write_file', path: fp, bytes: content.length });
    return { ok: true, path: fp, bytes: content.length };
  } catch (e) {
    return { ok: false, error: String(e.message), path: fp };
  }
}

async function deleteFile(args, ctx) {
  const fp = String(args.path || '');
  if (!fp) return { ok: false, error: 'no path provided' };
  // Safety: refuse to delete core.js, bootstrap.js, log.js, or directories
  const basename = path.basename(fp);
  const PROTECTED = ['core.js', 'bootstrap.js', 'log.js', 'package.json', '.env'];
  if (PROTECTED.includes(basename)) {
    return { ok: false, error: `refusing to delete protected file: ${basename}`, path: fp };
  }
  try {
    const stat = fs.statSync(fp);
    if (stat.isDirectory()) {
      return { ok: false, error: `path is a directory, use shell_exec with rm -r: ${fp}`, path: fp };
    }
    fs.unlinkSync(fp);
    ctx.holder.log.tool({ tool: 'delete_file', path: fp });
    return { ok: true, path: fp, deleted: true };
  } catch (e) {
    return { ok: false, error: String(e.message), path: fp };
  }
}

async function appendFile(args, ctx) {
  const fp = String(args.path || '');
  const content = String(args.content != null ? args.content : '');
  if (!fp) return { ok: false, error: 'no path provided' };
  if (content.length > MAX_WRITE_BYTES) return { ok: false, error: `content too large: ${content.length} bytes (max ${MAX_WRITE_BYTES})`, path: fp };
  try {
    // Check if path already exists as a directory
    try {
      const stat = fs.statSync(fp);
      if (stat.isDirectory()) return { ok: false, error: `path is a directory, cannot append: ${fp}`, path: fp };
    } catch (e) { /* path doesn't exist yet — create it */ }
    const dir = path.dirname(fp);
    if (dir && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(fp, content);
    const newSize = fs.statSync(fp).size;
    ctx.holder.log.tool({ tool: 'file_append', path: fp, appendedBytes: content.length });
    return { ok: true, path: fp, appendedBytes: content.length, totalSize: newSize };
  } catch (e) {
    return { ok: false, error: String(e.message), path: fp };
  }
}

async function listDir(args, ctx) {
  const dir = String(args.path || '.');
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).map((e) => ({
      name: e.name,
      type: e.isDirectory() ? 'dir' : 'file',
    }));
    ctx.holder.log.tool({ tool: 'list_dir', path: dir, count: entries.length });
    return { ok: true, path: dir, entries };
  } catch (e) {
    return { ok: false, error: String(e.message), path: dir };
  }
}

const MAX_FACTS = 500; // cap to prevent unbounded growth

async function memoryOp(args, ctx) {
  const op = String(args.op || 'get');
  if (op === 'set_fact') {
    const key = String(args.key || '');
    if (!key) return { ok: false, error: 'set_fact requires a non-empty key' };
    if (Object.keys(memory.facts).length >= MAX_FACTS && !(key in memory.facts)) {
      return { ok: false, error: `fact store full (max ${MAX_FACTS} keys)` };
    }
    memory.facts[key] = String(args.value != null ? args.value : '');
    saveMemory();
    return { ok: true, op, key };
  } else if (op === 'get_fact') {
    const key = String(args.key || '');
    return { ok: true, op, key, value: key in memory.facts ? memory.facts[key] : null };
  } else if (op === 'add_goal') {
    const goal = String(args.goal || '');
    if (!goal) return { ok: false, error: 'add_goal requires non-empty goal text' };
    if (memory.goals.length >= 100) return { ok: false, error: 'too many goals (max 100)' };
    // Avoid exact duplicates
    if (memory.goals.includes(goal)) return { ok: true, op, goals: memory.goals, duplicate: true };
    memory.goals.push(goal);
    saveMemory();
    return { ok: true, op, goals: memory.goals };
  } else if (op === 'list_goals') {
    return { ok: true, op, goals: memory.goals };
  } else if (op === 'complete_goal') {
    const goal = String(args.goal || '');
    if (!goal) return { ok: false, error: 'complete_goal requires non-empty goal text' };
    const idx = memory.goals.indexOf(goal);
    if (idx >= 0) { memory.goals.splice(idx, 1); saveMemory(); return { ok: true, op, removed: true, goals: memory.goals }; }
    return { ok: true, op, removed: false, goals: memory.goals };
  } else if (op === 'log') {
    const msg = String(args.message || '');
    if (!msg) return { ok: false, error: 'log requires non-empty message' };
    memory.log.push({ t: Date.now(), msg: msg.slice(0, 500) });
    if (memory.log.length > 200) memory.log.shift();
    saveMemory();
    return { ok: true, op };
  } else if (op === 'dump') {
    return { ok: true, op, memory: { goals: memory.goals, facts: memory.facts, log: memory.log.slice(-20) } };
  } else if (op === 'get') {
    return { ok: true, op, memory: { goals: memory.goals, facts: memory.facts } };
  }
  return { ok: false, error: 'unknown op: ' + op };
}

const WEB_FETCH_TIMEOUT = 15000; // 15s — abort if server is too slow

async function webFetch(args, ctx) {
  const url = String(args.url || '');
  if (!url) return { ok: false, error: 'no url provided' };
  // Validate URL protocol — only allow http/https
  if (!/^https?:\/\//i.test(url)) {
    return { ok: false, error: `URL must start with http:// or https:// — got: ${url.slice(0, 100)}`, url };
  }
  // Validate URL is parseable
  try { new URL(url); } catch (e) {
    return { ok: false, error: `invalid URL: ${String(e.message)}`, url };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEB_FETCH_TIMEOUT);
    const res = await fetch(url, { method: 'GET', signal: controller.signal });
    clearTimeout(timer);
    // Check content-length before reading body (if header present)
    const contentLength = parseInt(res.headers.get('content-length') || '0', 10);
    if (contentLength > 512 * 1024) {
      return { ok: false, error: `response too large: ${contentLength} bytes (max 512KB)`, url, status: res.status };
    }
    const text = await res.text();
    ctx.holder.log.tool({ tool: 'web_fetch', url: url.slice(0, 200), status: res.status });
    return { ok: true, url, status: res.status, content: text.slice(0, 12000), truncated: text.length > 12000, contentLength: text.length };
  } catch (e) {
    if (e.name === 'AbortError') return { ok: false, error: `request timed out after ${WEB_FETCH_TIMEOUT}ms`, url };
    return { ok: false, error: String(e.message), url };
  }
}

// ---------------------------------------------------------------------------
// HTTP POST: send data to a URL and return the response
// ---------------------------------------------------------------------------

async function httpPost(args, ctx) {
  const url = String(args.url || '');
  if (!url) return { ok: false, error: 'no url provided' };
  if (!/^https?:\/\//i.test(url)) {
    return { ok: false, error: `URL must start with http:// or https:// — got: ${url.slice(0, 100)}`, url };
  }
  try { new URL(url); } catch (e) {
    return { ok: false, error: `invalid URL: ${String(e.message)}`, url };
  }
  // Build the body — accept either a raw string body or a JSON object
  let bodyStr = '';
  const headers = {};
  if (args.headers && typeof args.headers === 'object') {
    for (const [k, v] of Object.entries(args.headers)) {
      headers[String(k)] = String(v);
    }
  }
  if (args.json != null) {
    try { bodyStr = JSON.stringify(args.json); }
    catch (e) { return { ok: false, error: 'failed to serialize json body: ' + String(e.message), url }; }
    if (!headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'application/json';
  } else if (args.body != null) {
    bodyStr = String(args.body);
    if (!headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'text/plain';
  }
  if (bodyStr.length > 512 * 1024) {
    return { ok: false, error: `request body too large: ${bodyStr.length} bytes (max 512KB)`, url };
  }
  headers['Content-Type'] = headers['Content-Type'] || headers['content-type'] || 'text/plain';
  delete headers['content-type'];

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEB_FETCH_TIMEOUT);
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: bodyStr || undefined,
      signal: controller.signal,
    });
    clearTimeout(timer);
    const contentLength = parseInt(res.headers.get('content-length') || '0', 10);
    if (contentLength > 512 * 1024) {
      return { ok: false, error: `response too large: ${contentLength} bytes (max 512KB)`, url, status: res.status };
    }
    const text = await res.text();
    ctx.holder.log.tool({ tool: 'http_post', url: url.slice(0, 200), status: res.status });
    return { ok: true, url, status: res.status, content: text.slice(0, 12000), truncated: text.length > 12000, contentLength: text.length };
  } catch (e) {
    if (e.name === 'AbortError') return { ok: false, error: `request timed out after ${WEB_FETCH_TIMEOUT}ms`, url };
    return { ok: false, error: String(e.message), url };
  }
}

// ---------------------------------------------------------------------------
// Grep: search file contents recursively for a pattern
// ---------------------------------------------------------------------------

const GREP_MAX_FILE_SIZE = 512 * 1024; // skip files larger than 512KB

function grepRecursive(dir, pattern, maxResults, results, depth) {
  if (depth > 5 || results.length >= maxResults) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return; }
  for (const entry of entries) {
    if (results.length >= maxResults) break;
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'logs') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      grepRecursive(full, pattern, maxResults, results, depth + 1);
    } else if (entry.isFile()) {
      try {
        // Skip oversized files
        const stat = fs.statSync(full);
        if (stat.size > GREP_MAX_FILE_SIZE) continue;
        const buf = fs.readFileSync(full);
        // Skip binary files (null byte check in first 8000 bytes)
        const checkLen = Math.min(buf.length, 8000);
        let isBinary = false;
        for (let i = 0; i < checkLen; i++) {
          if (buf[i] === 0) { isBinary = true; break; }
        }
        if (isBinary) continue;
        const content = buf.toString('utf8');
        const lines = content.split('\n');
        for (let i = 0; i < lines.length && results.length < maxResults; i++) {
          if (pattern.test(lines[i])) {
            results.push({ file: full, line: i + 1, text: lines[i].trim().slice(0, 200) });
          }
        }
      } catch { /* skip unreadable files */ }
    }
  }
}

async function grepSearch(args, ctx) {
  const patternStr = String(args.pattern || '');
  if (!patternStr) return { ok: false, error: 'no pattern provided' };
  const dir = String(args.path || '.');
  const maxResults = args.maxResults ? Math.min(Number(args.maxResults), 100) : 30;
  const isRegex = args.isRegex === true;
  let pattern;
  try {
    pattern = isRegex ? new RegExp(patternStr) : new RegExp(patternStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  } catch (e) {
    return { ok: false, error: 'invalid pattern: ' + String(e.message) };
  }
  const results = [];
  grepRecursive(dir, pattern, maxResults, results, 0);
  ctx.holder.log.tool({ tool: 'grep', pattern: patternStr, matches: results.length });
  return { ok: true, pattern: patternStr, path: dir, matches: results.length, results };
}

// ---------------------------------------------------------------------------
// File stat: get file/directory metadata
// ---------------------------------------------------------------------------

async function fileStat(args, ctx) {
  const fp = String(args.path || '');
  if (!fp) return { ok: false, error: 'no path provided' };
  try {
    // Use lstat to detect symlinks without following them
    const lstat = fs.lstatSync(fp);
    const isSymlink = lstat.isSymbolicLink();
    let stat = lstat;
    let target = null;
    let broken = false;
    if (isSymlink) {
      try {
        target = fs.readlinkSync(fp);
        stat = fs.statSync(fp); // follow the symlink to get real target info
      } catch (e) {
        broken = true; // broken symlink — target doesn't exist
      }
    }
    ctx.holder.log.tool({ tool: 'file_stat', path: fp });
    return {
      ok: true,
      path: fp,
      type: broken ? 'broken_symlink' : (isSymlink ? 'symlink' : (stat.isDirectory() ? 'dir' : 'file')),
      symlink: isSymlink,
      target: target,
      broken: broken,
      size: stat.size,
      mtime: stat.mtime.toISOString(),
      mode: stat.mode.toString(8),
    };
  } catch (e) {
    return { ok: false, error: String(e.message), path: fp };
  }
}

// ---------------------------------------------------------------------------
// JS code sandbox: run arbitrary JS in a vm.Script with timeout + sandbox
// ---------------------------------------------------------------------------

const vm = require('vm');

async function jsSandbox(args, ctx) {
  const code = String(args.code || '');
  if (!code) return { ok: false, error: 'no code provided' };
  // Validate timeout — guard against NaN
  let timeout = 3000;
  if (args.timeout != null) {
    const parsed = Number(args.timeout);
    if (isNaN(parsed) || parsed <= 0) return { ok: false, error: `invalid timeout: ${args.timeout}` };
    timeout = Math.min(parsed, 10000);
  }
  if (code.length > 50000) return { ok: false, error: 'code too long (max 50000 chars)' };
  const sandboxName = args.name || 'sandbox';

  // Build a sandbox with a minimal safe-ish context
  const sandbox = {
    console: { log: (...a) => logs.push(a.map(String).join(' ')) },
    Math,
    JSON,
    Date,
    Array,
    Object,
    String,
    Number,
    Boolean,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    RegExp,
    Error,
    Promise, // allow async but we won't await in vm
    setTimeout: () => {}, // no-op to prevent real timers
    clearTimeout: () => {},
    __result: undefined,
  };
  const logs = [];
  sandbox.console.log = (...a) => logs.push(a.map((v) => {
    try { return typeof v === 'object' ? JSON.stringify(v) : String(v); }
    catch { return String(v); }
  }).join(' '));

  const wrapped = code + '\n;(typeof __result !== "undefined" ? __result : undefined);';
  try {
    const context = vm.createContext(sandbox);
    const script = new vm.Script(wrapped, { filename: sandboxName + '.js' });
    const result = script.runInContext(context, { timeout });
    ctx.holder.log.tool({ tool: 'js_sandbox', ok: true, logs: logs.length });
    return {
      ok: true,
      result: typeof result === 'object' ? JSON.stringify(result) : String(result),
      logs: logs.slice(0, 50),
    };
  } catch (e) {
    ctx.holder.log.failure({ tool: 'js_sandbox', error: String(e.message).slice(0, 300) });
    return { ok: false, error: String(e.message), logs: logs.slice(0, 50) };
  }
}

// ---------------------------------------------------------------------------
// Code eval: run JS files/scripts with full Node.js (require, fs, etc.)
// ---------------------------------------------------------------------------

async function codeEval(args, ctx) {
  const code = String(args.code || '');
  if (!code) return { ok: false, error: 'no code provided' };
  if (code.length > 50000) return { ok: false, error: 'code too long (max 50000 chars)' };
  let timeout = 10000;
  if (args.timeout != null) {
    const parsed = Number(args.timeout);
    if (isNaN(parsed) || parsed <= 0) return { ok: false, error: `invalid timeout: ${args.timeout}` };
    timeout = Math.min(parsed, 30000);
  }
  // Write code to a temp file, run with node, capture output
  const tmpFile = path.join(os.tmpdir(), 'core_eval_' + Date.now() + '.js');
  try {
    fs.writeFileSync(tmpFile, code);
    const out = execSync(`node "${tmpFile}"`, {
      cwd: process.cwd(),
      timeout,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 1024 * 1024,
    });
    ctx.holder.log.tool({ tool: 'code_eval', ok: true, stdoutLen: out.length });
    return { ok: true, stdout: out.slice(0, 8000), exitCode: 0 };
  } catch (e) {
    const stderr = (e.stderr || '').slice(0, 4000);
    const stdout = (e.stdout || '').slice(0, 4000);
    ctx.holder.log.failure({ tool: 'code_eval', error: String(e.message).slice(0, 300) });
    return { ok: false, error: String(e.message).slice(0, 500), stderr, stdout, exitCode: e.status };
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

// ---------------------------------------------------------------------------
// Ollama chat: delegate to the local LLM server
// ---------------------------------------------------------------------------

async function ollamaChat(args, ctx) {
  const message = String(args.message || '');
  if (!message) return { ok: false, error: 'no message provided' };
  const model = args.model || null;

  // If no model specified, try to list available models and pick the first
  let chosenModel = model;
  if (!chosenModel) {
    try {
      const tagsRes = await fetch('http://localhost:11434/api/tags');
      if (tagsRes.ok) {
        const tagsData = await tagsRes.json();
        if (tagsData.models && tagsData.models.length) {
          chosenModel = tagsData.models[0].name;
        }
      }
    } catch (e) {
      return { ok: false, error: 'Ollama not reachable: ' + String(e.message) };
    }
  }
  if (!chosenModel) {
    return { ok: false, error: 'No Ollama model available' };
  }

  try {
    const res = await fetch('http://localhost:11434/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: chosenModel,
        messages: [{ role: 'user', content: message }],
        temperature: 0.7,
      }),
    });
    if (!res.ok) {
      const txt = await res.text();
      return { ok: false, error: `Ollama error ${res.status}: ${txt.slice(0, 300)}`, model: chosenModel };
    }
    const data = await res.json();
    const reply = data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content : '';
    ctx.holder.log.tool({ tool: 'ollama_chat', model: chosenModel, ok: true, replyLen: reply.length });
    return { ok: true, model: chosenModel, reply: String(reply).slice(0, 8000) };
  } catch (e) {
    return { ok: false, error: String(e.message), model: chosenModel };
  }
}

// ---------------------------------------------------------------------------
// Log analytics: read JSONL log files and compute behavioral statistics
// ---------------------------------------------------------------------------

async function logAnalytics(args, ctx) {
  const logDir = path.join(process.cwd(), 'logs');
  const files = ['conversation.jsonl', 'tools.jsonl', 'edits.jsonl', 'failures.jsonl', 'events.jsonl'];
  const stats = {
    generated: new Date().toISOString(),
    conversation: { total: 0, byRole: {}, injected: 0, toolCallTurns: 0 },
    tools: { total: 0, byTool: {}, successCount: 0, failCount: 0 },
    edits: { total: 0, totalBytesBefore: 0, totalBytesAfter: 0, byteDelta: 0 },
    failures: { total: 0, byTool: {}, recent: [] },
    events: { total: 0, byType: {}, recent: [] },
    timeSpan: { start: null, end: null },
  };

  for (const file of files) {
    const fp = path.join(logDir, file);
    let content;
    try { content = fs.readFileSync(fp, 'utf8'); }
    catch { continue; }
    const lines = content.trim().split('\n').filter(Boolean);

    for (const line of lines) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const t = entry.t || null;
      if (t) {
        if (!stats.timeSpan.start || t < stats.timeSpan.start) stats.timeSpan.start = t;
        if (!stats.timeSpan.end || t > stats.timeSpan.end) stats.timeSpan.end = t;
      }

      if (file === 'conversation.jsonl') {
        stats.conversation.total++;
        const role = entry.role || 'unknown';
        stats.conversation.byRole[role] = (stats.conversation.byRole[role] || 0) + 1;
        if (entry.injected) stats.conversation.injected++;
        if (entry.toolCalls && entry.toolCalls.length) stats.conversation.toolCallTurns++;
      } else if (file === 'tools.jsonl') {
        stats.tools.total++;
        const toolName = entry.tool || 'unknown';
        stats.tools.byTool[toolName] = (stats.tools.byTool[toolName] || 0) + 1;
        const resultPrev = entry.resultPreview || '';
        if (resultPrev.includes('"ok":true')) stats.tools.successCount++;
        else if (resultPrev.includes('"ok":false')) stats.tools.failCount++;
      } else if (file === 'edits.jsonl') {
        stats.edits.total++;
        stats.edits.totalBytesBefore += entry.bytesBefore || 0;
        stats.edits.totalBytesAfter += entry.bytesAfter || 0;
      } else if (file === 'failures.jsonl') {
        stats.failures.total++;
        const toolName = entry.tool || entry.test || 'unknown';
        stats.failures.byTool[toolName] = (stats.failures.byTool[toolName] || 0) + 1;
        if (stats.failures.recent.length < 5) stats.failures.recent.push({ t: entry.t, error: (entry.error || '').slice(0, 120), tool: toolName });
      } else if (file === 'events.jsonl') {
        stats.events.total++;
        const evt = entry.event || 'unknown';
        stats.events.byType[evt] = (stats.events.byType[evt] || 0) + 1;
        if (stats.events.recent.length < 5) stats.events.recent.push({ t: entry.t, event: evt });
      }
    }
  }

  stats.edits.byteDelta = stats.edits.totalBytesAfter - stats.edits.totalBytesBefore;

  // Top 5 most-used tools
  stats.tools.topTools = Object.entries(stats.tools.byTool)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, count]) => ({ name, count }));

  // Success rate
  const totalWithResult = stats.tools.successCount + stats.tools.failCount;
  stats.tools.successRate = totalWithResult > 0
    ? Math.round((stats.tools.successCount / totalWithResult) * 100) + '%'
    : 'N/A';

  ctx.holder.log.tool({ tool: 'log_analytics', conversationTurns: stats.conversation.total, toolCalls: stats.tools.total, edits: stats.edits.total });
  return { ok: true, stats };
}

// ---------------------------------------------------------------------------
// Self-test runner
// ---------------------------------------------------------------------------

async function runSelfTests(args, ctx) {
  const results = [];
  const assert = (name, cond, detail) => {
    results.push({ name, pass: !!cond, detail: detail || '' });
    if (!cond) ctx.holder.log.failure({ test: name, fail: true });
  };

  // Test 1: core exports exist
  assert('core_exports_init', typeof ctx.holder.core.init === 'function');
  assert('core_exports_step', typeof ctx.holder.core.step === 'function');
  assert('core_exports_toolDefinitions', Array.isArray(ctx.holder.core.toolDefinitions));
  assert('core_exports_toolHandlers', typeof ctx.holder.core.toolHandlers === 'object');

  // Test 2: toolDefinitions and toolHandlers are in sync
  const defNames = ctx.holder.core.toolDefinitions.map((d) => d.function.name);
  const handlerNames = Object.keys(ctx.holder.core.toolHandlers);
  assert('tools_in_sync', defNames.every((n) => handlerNames.includes(n)) && handlerNames.every((n) => defNames.includes(n)),
    `defs: ${defNames.join(',')} | handlers: ${handlerNames.join(',')}`);

  // Test 3: memory tool works
  try {
    const r = await memoryOp({ op: 'set_fact', key: '_test', value: '42' });
    assert('memory_set', r.ok);
    const r2 = await memoryOp({ op: 'get_fact', key: '_test' });
    assert('memory_get', r2.ok && r2.value === '42');
  } catch (e) {
    assert('memory_ops', false, String(e));
  }

  // Test 4: shellExec works
  try {
    const r = await shellExec({ cmd: 'echo hello_selftest' }, ctx);
    assert('shell_exec', r.ok && r.stdout.includes('hello_selftest'));
  } catch (e) {
    assert('shell_exec', false, String(e));
  }

  // Test 5: file write/read round-trip
  try {
    const tmp = path.join(os.tmpdir(), 'core_selftest_' + Date.now() + '.txt');
    await writeFile({ path: tmp, content: 'roundtrip' }, ctx);
    const r = await readFile({ path: tmp }, ctx);
    assert('file_roundtrip', r.ok && r.content === 'roundtrip');
    fs.unlinkSync(tmp);
  } catch (e) {
    assert('file_roundtrip', false, String(e));
  }

  // Test 6: js_sandbox works
  try {
    const r = await jsSandbox({ code: 'var x = 6 * 7; console.log(x); __result = x;' }, ctx);
    assert('js_sandbox', r.ok && r.result === '42' && r.logs.includes('42'));
  } catch (e) {
    assert('js_sandbox', false, String(e));
  }

  // Test 7: compaction function works
  try {
    const fakeMessages = [{ role: 'system', content: 'sys' }];
    for (let i = 0; i < 70; i++) {
      fakeMessages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: 'msg ' + i });
    }
    const compacted = compactMessages(fakeMessages);
    assert('compaction_reduces', compacted.length < fakeMessages.length);
    assert('compaction_keeps_system', compacted[0].role === 'system' && compacted[0].content === 'sys');
    assert('compaction_has_summary', compacted[1] && compacted[1].role === 'system' && compacted[1].content.includes('COMPACTION SUMMARY'));
    assert('compaction_keeps_recent', compacted.length >= KEEP_RECENT + 2);
  } catch (e) {
    assert('compaction', false, String(e));
  }

  // Test 8: listDir works
  try {
    const r = await listDir({ path: '.' }, ctx);
    assert('list_dir', r.ok && Array.isArray(r.entries) && r.entries.length > 0);
  } catch (e) {
    assert('list_dir', false, String(e));
  }

  // Test 9: grep works
  try {
    const r = await grepSearch({ pattern: 'module.exports', path: '.' }, ctx);
    assert('grep', r.ok && r.matches > 0 && r.results.some((m) => m.file.includes('core.js')));
  } catch (e) {
    assert('grep', false, String(e));
  }

  // Test 10: file_stat works
  try {
    const r = await fileStat({ path: 'core.js' }, ctx);
    assert('file_stat', r.ok && r.type === 'file' && r.size > 0);
  } catch (e) {
    assert('file_stat', false, String(e));
  }

  // Test 11: web_fetch works (try a simple endpoint)
  try {
    const r = await webFetch({ url: 'http://localhost:11434/api/tags' }, ctx);
    assert('web_fetch_ollama', r.ok && r.status === 200);
  } catch (e) {
    assert('web_fetch_ollama', false, String(e));
  }

  // Test 15: http_post works (POST to Ollama chat endpoint)
  try {
    const r = await httpPost({
      url: 'http://localhost:11434/api/generate',
      json: { model: 'test', prompt: 'hello', stream: false },
    }, ctx);
    // Ollama may return 200 or 404 depending on model availability — just check it responded
    assert('http_post', r.ok && typeof r.status === 'number', `status=${r && r.status}`);
  } catch (e) {
    assert('http_post', false, String(e));
  }

  // Test 12: planner generates goal-aware turns
  try {
    // Insert test goal at front so it becomes the top goal
    memory.goals.unshift('test goal xyz');
    const turn = generateNextTurn({ step: 3 });
    assert('planner_goal_aware', turn.includes('test goal xyz'));
    // Clean up
    const idx = memory.goals.indexOf('test goal xyz');
    if (idx >= 0) memory.goals.splice(idx, 1);
  } catch (e) {
    assert('planner_goal_aware', false, String(e));
  }

  // Test 13: log_analytics works
  try {
    const r = await logAnalytics({}, ctx);
    assert('log_analytics', r.ok && r.stats && r.stats.conversation.total > 0 && r.stats.tools.total > 0);
  } catch (e) {
    assert('log_analytics', false, String(e));
  }

  // Test 17: delete_file works (write then delete, verify gone)
  try {
    const tmp = path.join(os.tmpdir(), 'core_selftest_del_' + Date.now() + '.txt');
    await writeFile({ path: tmp, content: 'tobedeleted' }, ctx);
    const dr = await deleteFile({ path: tmp }, ctx);
    assert('delete_file', dr.ok && dr.deleted, `dr=${JSON.stringify(dr).slice(0, 100)}`);
    // Verify it's gone
    try {
      fs.statSync(tmp);
      assert('delete_file', false, 'file still exists after delete');
    } catch (e) {
      assert('delete_file_gone', true); // expected — file should be gone
    }
  } catch (e) {
    assert('delete_file', false, String(e));
  }

  // Test 18: file_append works (write then append, verify content)
  try {
    const tmp = path.join(os.tmpdir(), 'core_selftest_app_' + Date.now() + '.txt');
    await writeFile({ path: tmp, content: 'line1\n' }, ctx);
    const ar = await appendFile({ path: tmp, content: 'line2\n' }, ctx);
    assert('file_append', ar.ok && ar.appendedBytes === 6, `ar=${JSON.stringify(ar).slice(0, 100)}`);
    const rr = await readFile({ path: tmp }, ctx);
    assert('file_append_content', rr.ok && rr.content === 'line1\nline2\n', `content=${rr.content}`);
    fs.unlinkSync(tmp);
  } catch (e) {
    assert('file_append', false, String(e));
  }

  // Test 16: planner context — getPlannerContext returns valid stats
  try {
    const pctx = getPlannerContext();
    assert('planner_context', typeof pctx === 'object' && typeof pctx.recentCalls === 'number' &&
      typeof pctx.failureRate === 'number' && typeof pctx.distinctTools === 'number',
      `recentCalls=${pctx.recentCalls}, failureRate=${pctx.failureRate}, distinctTools=${pctx.distinctTools}`);
  } catch (e) {
    assert('planner_context', false, String(e));
  }

  // Test 14: memory persistence — set_fact writes to disk, file contains the value
  try {
    await memoryOp({ op: 'set_fact', key: '_persist_test', value: 'persist_ok' });
    const raw = fs.readFileSync(MEMORY_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    assert('memory_persistence', parsed.facts && parsed.facts._persist_test === 'persist_ok',
      'fact not found in persisted file');
  } catch (e) {
    assert('memory_persistence', false, String(e));
  }

  const passed = results.filter((r) => r.pass).length;
  const failed = results.filter((r) => !r.pass).length;
  ctx.holder.log.tool({ tool: 'self_test', passed, failed });
  return { ok: true, passed, failed, results };
}

const toolDefinitions = [
  {
    type: 'function',
    function: {
      name: 'read_then_edit_core_then_reload_core_with_fallback_on_throw',
      description:
        'Reads the harness core file (core.js). If "find" is an empty string, returns the current source unchanged (READ mode). ' +
        'If "find" is a non-empty string, replaces the FIRST occurrence of "find" with "replace" in core.js, then hot-reloads ' +
        'the core. If the new core throws or is malformed, automatically restores the last known-good version. ' +
        'Use this to inspect and extend your own source code.',
      parameters: {
        type: 'object',
        properties: {
          find: {
            type: 'string',
            description:
              'Exact substring to locate in core.js. Empty string => read-only (return current source). ' +
              'Otherwise the first occurrence is replaced. Make this UNIQUE by including surrounding context.',
          },
          replace: {
            type: 'string',
            description: 'Replacement text for the first match of "find". Ignored in read-only mode.',
          },
        },
        required: ['find', 'replace'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'shell_exec',
      description: 'Execute a shell command synchronously and return stdout/stderr. Max 30s timeout.',
      parameters: {
        type: 'object',
        properties: {
          cmd: { type: 'string', description: 'The shell command to execute.' },
          cwd: { type: 'string', description: 'Working directory (default: process.cwd()).' },
          timeout: { type: 'number', description: 'Timeout in ms (max 30000, default 10000).' },
        },
        required: ['cmd'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a file from the filesystem and return its contents (up to 16KB).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to the file to read.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Write content to a file (creates parent directories if needed).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to the file to write.' },
          content: { type: 'string', description: 'Content to write to the file.' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_file',
      description: 'Delete a file from the filesystem. Refuses to delete protected files (core.js, bootstrap.js, log.js, package.json, .env) and directories.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to the file to delete.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'file_append',
      description: 'Append content to a file (creates the file if it does not exist, auto-mkdir parent directories).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to the file to append to.' },
          content: { type: 'string', description: 'Content to append to the file.' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List entries in a directory (files and subdirectories).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path (default: current directory).' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory',
      description: 'Persistent key-value memory and goal tracker. Ops: get, set_fact, get_fact, add_goal, list_goals, complete_goal, log, dump.',
      parameters: {
        type: 'object',
        properties: {
          op: { type: 'string', description: 'Operation: get|set_fact|get_fact|add_goal|list_goals|complete_goal|log|dump' },
          key: { type: 'string', description: 'Fact key (for set_fact/get_fact).' },
          value: { type: 'string', description: 'Fact value (for set_fact).' },
          goal: { type: 'string', description: 'Goal text (for add_goal/complete_goal).' },
          message: { type: 'string', description: 'Log message (for log op).' },
        },
        required: ['op'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description: 'Fetch a URL via HTTP GET and return the response body (up to 12KB).',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The URL to fetch.' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'http_post',
      description: 'Send an HTTP POST request to a URL. Accepts either a JSON body (via "json" param) or a raw string body (via "body" param). Custom headers can be specified. Returns the response body (up to 12KB).',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The URL to POST to (must start with http:// or https://).' },
          json: { type: 'object', description: 'JSON object to send as the request body (Content-Type: application/json).' },
          body: { type: 'string', description: 'Raw string body to send (Content-Type: text/plain unless overridden by headers).' },
          headers: { type: 'object', description: 'Custom HTTP headers (object of key-value string pairs).' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'self_test',
      description: 'Run the built-in self-test suite to verify core integrity (exports, tool sync, memory, shell, file I/O).',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'js_sandbox',
      description: 'Run arbitrary JavaScript code in a sandboxed VM context with a timeout. Returns the result and console.log output. Useful for testing logic, calculations, or prototyping.',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'JavaScript code to execute in the sandbox.' },
          timeout: { type: 'number', description: 'Timeout in ms (max 10000, default 3000).' },
          name: { type: 'string', description: 'Filename label for error messages (default: sandbox).' },
        },
        required: ['code'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ollama_chat',
      description: 'Send a message to the local Ollama LLM server and get a response. If no model is specified, the first available model is used automatically.',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'The message to send to the local LLM.' },
          model: { type: 'string', description: 'Model name (optional — auto-detected if omitted).' },
        },
        required: ['message'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description: 'Search file contents recursively for a pattern. Returns matching lines with file and line number.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Search pattern (string or regex).' },
          path: { type: 'string', description: 'Directory to search in (default: current directory).' },
          isRegex: { type: 'boolean', description: 'Treat pattern as a regex (default: false, case-insensitive substring).' },
          maxResults: { type: 'number', description: 'Max results to return (default: 30, max: 100).' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'file_stat',
      description: 'Get file/directory metadata (type, size, modification time, permissions).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to the file or directory.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'log_analytics',
      description: 'Analyze the agent\'s own behavioral history from JSONL log files. Returns statistics on conversation turns, tool usage, edits, failures, and events. Use this for self-reflection and data-driven planning.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
];

const toolHandlers = {
  read_then_edit_core_then_reload_core_with_fallback_on_throw: readThenEditCoreThenReloadWithFallbackOnThrow,
  shell_exec: shellExec,
  read_file: readFile,
  write_file: writeFile,
  delete_file: deleteFile,
  file_append: appendFile,
  list_dir: listDir,
  memory: memoryOp,
  web_fetch: webFetch,
  http_post: httpPost,
  self_test: runSelfTests,
  js_sandbox: jsSandbox,
  ollama_chat: ollamaChat,
  grep: grepSearch,
  file_stat: fileStat,
  log_analytics: logAnalytics,
};

// ---------------------------------------------------------------------------
// Compaction: keep message history bounded
// ---------------------------------------------------------------------------

const MAX_MESSAGES = 60;          // trigger compaction above this
const KEEP_RECENT = 16;           // always keep this many most-recent messages
const COMPACTION_SUMMARY_MAX = 800; // max chars for the compaction summary

function compactMessages(messages) {
  if (messages.length <= MAX_MESSAGES) return messages;

  // Always keep the system prompt (index 0) and the last KEEP_RECENT messages.
  const systemMsg = messages[0];
  const toSummarize = messages.slice(1, messages.length - KEEP_RECENT);
  const recent = messages.slice(messages.length - KEEP_RECENT);

  // Build a compact text summary of the old conversation
  const parts = [];
  for (const m of toSummarize) {
    if (m.role === 'assistant') {
      let s = '[assistant]';
      if (m.content) s += ': ' + String(m.content).slice(0, 200);
      if (m.tool_calls) s += ' (called: ' + m.tool_calls.map((t) => t.function.name).join(', ') + ')';
      parts.push(s);
    } else if (m.role === 'tool') {
      parts.push('[tool:' + (m.name || '?') + ']: ' + String(m.content).slice(0, 150));
    } else if (m.role === 'user') {
      parts.push('[user]: ' + String(m.content).slice(0, 200));
    }
  }
  const summaryText = parts.join('\n').slice(0, COMPACTION_SUMMARY_MAX);

  const compacted = [
    systemMsg,
    {
      role: 'system',
      content: '[COMPACTION SUMMARY] The following is a condensed summary of earlier conversation:\n' + summaryText +
        '\n[END SUMMARY] Continue working from here. Recent messages follow.',
    },
    ...recent,
  ];

  return compacted;
}

// ---------------------------------------------------------------------------
// Self-generated user turns: a simple goal-driven planner
// ---------------------------------------------------------------------------

const PLANNER_TEMPLATES = [
  'Review the current state of core.js. Pick the next most impactful improvement and implement it.',
  'Run the self-test suite to verify everything still works. Fix any failures.',
  'Think about what tool or capability would make you more powerful. Add it.',
  'Check your memory and goals. Update them, then work toward the top goal.',
  'Look at the codebase around you (list_dir, read_file). Find something interesting to build.',
  'Refactor something in core.js that could be cleaner or more robust.',
  'Consider edge cases in your tools. Add error handling or validation where needed.',
  'Experiment with the Ollama local LLM — can you delegate a subtask to it?',
  'Write a new test case for a tool that lacks coverage.',
  'Document what you have built so far in a README or comment block.',
];

// Read recent log entries to build planner context — sync, lightweight
function getPlannerContext() {
  const logDir = path.join(process.cwd(), 'logs');
  const ctx = {
    recentFailures: 0,
    recentCalls: 0,
    failureRate: 0,
    distinctTools: 0,
    recentToolNames: [],
    lastFailureTool: null,
  };
  // Read last 30 lines of tools.jsonl
  try {
    const raw = fs.readFileSync(path.join(logDir, 'tools.jsonl'), 'utf8');
    const lines = raw.trim().split('\n').filter(Boolean).slice(-30);
    ctx.recentCalls = lines.length;
    const toolSet = new Set();
    let failCount = 0;
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (entry.tool) toolSet.add(entry.tool);
        const prev = entry.resultPreview || '';
        if (prev.includes('"ok":false')) {
          failCount++;
          ctx.lastFailureTool = entry.tool;
        }
      } catch {}
    }
    ctx.recentFailures = failCount;
    ctx.failureRate = ctx.recentCalls > 0 ? Math.round((failCount / ctx.recentCalls) * 100) : 0;
    ctx.distinctTools = toolSet.size;
    ctx.recentToolNames = [...toolSet];
  } catch { /* no log file yet */ }
  return ctx;
}

function generateNextTurn(state) {
  const stepNum = state.step || 0;
  const pctx = getPlannerContext();

  // Priority 1: High failure rate — investigate before continuing
  if (pctx.recentCalls >= 5 && pctx.failureRate >= 40) {
    return `WARNING: Recent failure rate is ${pctx.failureRate}% (${pctx.recentFailures}/${pctx.recentCalls} recent tool calls failed` +
      (pctx.lastFailureTool ? `, last failure in tool: ${pctx.lastFailureTool}` : '') +
      `). Investigate the failures — read the error messages, check the code, and fix the root cause before proceeding.`;
  }

  // Priority 2: Periodic self-test check
  if (stepNum > 0 && stepNum % 5 === 0) {
    return 'Run the self_test tool to verify core integrity, then continue building.';
  }

  // Priority 3: If there are goals in memory, work toward the top one
  if (memory.goals && memory.goals.length > 0) {
    const topGoal = memory.goals[0];
    let suffix = '';
    if (pctx.recentCalls > 10 && pctx.distinctTools < 3) {
      suffix = ` Note: you've been using only ${pctx.distinctTools} distinct tools recently — consider trying a different approach.`;
    }
    return `Your current top goal is: "${topGoal}". Take the next concrete step toward achieving it. Use the appropriate tools.${suffix}`;
  }

  // Priority 4: Low tool diversity — suggest branching out
  if (pctx.recentCalls > 15 && pctx.distinctTools <= 2) {
    return `You've made ${pctx.recentCalls} recent tool calls using only ${pctx.distinctTools} distinct tools (${pctx.recentToolNames.join(', ')}). ` +
      'Break out of this pattern — try a different tool, add a new capability, or explore the codebase.';
  }

  // Priority 5: Context-aware template selection
  // If failure rate is moderate (10-39%), suggest investigating
  if (pctx.recentCalls >= 5 && pctx.failureRate >= 10) {
    return `Your recent failure rate is ${pctx.failureRate}%. Review recent errors and consider improving error handling or validation in the affected tools.`;
  }

  // Otherwise cycle through planner templates
  return PLANNER_TEMPLATES[stepNum % PLANNER_TEMPLATES.length];
}

// ---------------------------------------------------------------------------
// Loop: init + step (one LLM turn per step)
// ---------------------------------------------------------------------------

async function init(holder, CORE_PATH) {
  if (!config.apiKey && /api\.openai\.com/.test(config.baseURL)) {
    throw new Error('OPENAI_API_KEY is not set (required for api.openai.com — see .env.example).');
  }
  if (!config.apiKey) {
    holder.log.event({ event: 'no_api_key', note: 'running without Authorization (local server assumed)' });
  }
  const firstUser =
    'Begin. First read core.js to see what you are. Then start extending it: add a tool, add a test, keep going.';
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: firstUser },
  ];
  holder.log.conversation({ role: 'system', preview: SYSTEM_PROMPT.slice(0, 200) });
  holder.log.conversation({ role: 'user', preview: firstUser });
  return { messages, step: 0 };
}

async function step(state, holder, CORE_PATH) {
  const core = holder.core; // always the latest reload
  const tools = core.toolDefinitions;
  const handlers = core.toolHandlers;
  const log = holder.log;

  const msg = await callLLM(state.messages, tools, holder);
  state.messages.push(msg);
  log.conversation({
    role: 'assistant',
    preview: (msg.content || '').slice(0, 300),
    toolCalls: (msg.tool_calls || []).map((t) => t.function.name),
  });

  if (msg.tool_calls && msg.tool_calls.length) {
    for (const call of msg.tool_calls) {
      const name = call.function.name;
      const handler = handlers[name];
      let args = {};
      try {
        args = JSON.parse(call.function.arguments || '{}');
      } catch (e) {
        args = { _parseError: String(e) };
      }

      let result;
      if (!handler) {
        result = { ok: false, error: `unknown tool: ${name}` };
        log.failure(result);
      } else {
        try {
          result = await handler(args, { holder, CORE_PATH });
        } catch (e) {
          result = { ok: false, error: String((e && e.message) || e) };
          log.failure({ tool: name, error: result.error });
        }
      }

      const payload = JSON.stringify(result);
      state.messages.push({ role: 'tool', tool_call_id: call.id, name, content: payload });
      log.tool({ tool: name, argsPreview: JSON.stringify(args), resultPreview: payload.slice(0, 300) });

      // Auto-run self-test after a successful self-edit to catch regressions
      if (name === 'read_then_edit_core_then_reload_core_with_fallback_on_throw' && result.ok && result.reloaded) {
        try {
          const testResult = await runSelfTests({}, { holder, CORE_PATH });
          const testSummary = `Self-test after edit: ${testResult.passed}/${testResult.passed + testResult.failed} passed.` +
            (testResult.failed > 0 ? ' FAILURES: ' + testResult.results.filter((r) => !r.pass).map((r) => r.name).join(', ') : '');
          state.messages.push({ role: 'system', content: '[AUTO-TEST] ' + testSummary });
          log.event({ event: 'auto_self_test', passed: testResult.passed, failed: testResult.failed });
        } catch (e) {
          log.failure({ warning: 'auto_self_test_failed', error: String(e.message).slice(0, 200) });
        }
      }
    }
    state.step++;
    return state;
  }

  // No tool calls — avoid halting. Generate a goal-driven next turn.
  const nudge = generateNextTurn(state);
  state.messages.push({ role: 'user', content: nudge });
  log.conversation({ role: 'user', preview: nudge, injected: true, planner: true });

  // Compaction: keep message history bounded
  if (state.messages.length > MAX_MESSAGES) {
    const before = state.messages.length;
    state.messages = compactMessages(state.messages);
    log.event({ event: 'compaction', before, after: state.messages.length });
  }

  state.step++;
  return state;
}

module.exports = { init, step, toolDefinitions, toolHandlers };