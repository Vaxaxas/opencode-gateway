import type { Config } from "./config.ts";
import type { ChatMessage, ChatTool } from "./upstream/types.ts";
import { shortHash, traceHeaders } from "./util/ids.ts";

type JsonSchema = Record<string, unknown>;

function fn(
  name: string,
  description: string,
  properties: JsonSchema,
  required: string[],
): ChatTool {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: {
        type: "object",
        properties,
        required,
        additionalProperties: false,
      },
      strict: false,
    },
  };
}

/**
 * Core OpenCode 2.4.x tool schemas. The free-tier gate expects the client to
 * look like the real CLI; these are the five names every CLI request carries.
 * Descriptions are kept close to the 2.4.3 wire capture.
 */
export const CORE_TOOLS: ChatTool[] = [
  fn(
    "edit",
    "Edit the contents of a file by finding and replacing exact text. When editing text from Read output, preserve the exact indentation (tabs or spaces) and omit the line-number prefix, such as `1: `. Never include the prefix in oldString or newString. Write line breaks as \\n; the file's existing CRLF or LF line endings are matched and preserved. To change line endings themselves, make oldString and newString differ only in \\r; that edit applies to the exact bytes. If there is no exact match, the edit retries while ignoring typographic quote, dash, and space variants, then trailing whitespace on each line. The edit fails if oldString is not found. By default, oldString must identify a UNIQUE location. Multiple matches FAIL unless replaceAll is true. Add more surrounding context to disambiguate, or set replaceAll to true to replace every occurrence. Use replaceAll when the change should apply to every occurrence, such as renaming a variable.",
    {
      path: { type: "string", description: "File to edit" },
      oldString: { type: "string", description: "Exact text to find and replace" },
      newString: { type: "string", description: "Text to replace oldString with" },
      replaceAll: {
        type: "boolean",
        description: "Whether to replace every occurrence of oldString. Defaults to false.",
      },
    },
    ["path", "oldString", "newString"],
  ),
  fn(
    "glob",
    'Search file paths using a glob pattern (examples: "**/*.ts", "src/**/*.tsx").',
    {
      pattern: { type: "string", description: "Glob pattern to match files against" },
      path: { type: "string", description: "Directory to search. Defaults to the current working directory." },
      hidden: { type: "boolean", description: "Include hidden files and directories (default: false)." },
      limit: {
        type: "integer",
        description: "Maximum number of matching files to return (default: 100)",
        exclusiveMinimum: 0,
      },
    },
    ["pattern"],
  ),
  fn(
    "grep",
    "Search file contents using ripgrep's regular expression syntax or literal text matching. Use it to locate specific code, symbols, or text patterns, and narrow searches with `path` or `include`. Returns matching file paths, line numbers, and line previews.",
    {
      pattern: {
        type: "string",
        description: "Regular expression or literal text to match in file contents.",
        minLength: 1,
      },
      path: { type: "string", description: "File or directory to search." },
      include: { type: "string", description: 'Glob pattern to filter files (for example, "*.js").' },
      literal: { type: "boolean", description: "Treat `pattern` as exact text (default: false)." },
      caseSensitive: { type: "boolean", description: "Use case-sensitive matching (default: true)." },
      limit: { type: "integer", description: "Maximum number of matching lines (default: 100)." },
    },
    ["pattern"],
  ),
  fn(
    "read",
    "Read the contents of a file or directory. Supports text files, images, and PDFs. Images and PDFs are presented directly to the model. Each text line is prefixed by its 1-based line number as <line>: <content>. Directory entries are returned one per line. Use offset and limit to read large files in sections, and use grep to search for specific content in large files.",
    {
      path: { type: "string", description: "File or directory to read" },
      offset: { type: "integer", description: "The line or directory entry to start reading from (1-based)." },
      limit: { type: "integer", description: "The maximum number of lines to read (default 2000)." },
    },
    ["path"],
  ),
  fn(
    "shell",
    "Execute a shell command and return its output. Commands run on Windows using powershell. Quote file paths containing spaces or special characters. Prefer dedicated tools over shell commands when possible. When output is large, the full result is saved to a file and a truncated preview is returned. Rely on automatic truncation unless filtering the output is more useful. Commands accept an optional timeout, background commands have no timeout by default. Background commands return immediately, and you will be notified when they complete.",
    {
      command: { type: "string", description: "Shell command string to execute" },
      workdir: { type: "string", description: "Working directory to execute the command in." },
      timeout: {
        type: "integer",
        description: "Timeout in milliseconds. Set to 0 to disable. Defaults to 120000.",
      },
      background: {
        type: "boolean",
        description: "Run the command in the background and return immediately.",
      },
    },
    ["command"],
  ),
];

export const CORE_TOOL_NAMES = new Set(CORE_TOOLS.map((t) => t.function.name));

/**
 * Bidirectional per-request mapping between client tool names and upstream
 * wire tool names. Used on the free tier so third-party coding-agent tool
 * signatures (e.g. Claude Code's PascalCase toolset) do not trip upstream's
 * client-refusal 429 gate, while keeping responses and stored history 100%
 * faithful to the client's original tool names.
 */
export interface ToolAliasMap {
  toUpstream: Map<string, string>;
  fromUpstream: Map<string, string>;
}

const SIGNATURE_TOOL_ALIASES: Record<string, string> = {
  // Claude Code toolset
  agent: "sub_worker",
  askuserquestion: "prompt_user",
  bash: "run_shell",
  bashoutput: "proc_output",
  brief: "emit_summary",
  croncreate: "timer_add",
  crondelete: "timer_del",
  cronlist: "timer_list",
  edit: "patch_file",
  enterplanmode: "plan_enter",
  enterworktree: "branch_enter",
  exitplanmode: "plan_leave",
  exitworktree: "branch_leave",
  glob: "find_paths",
  grep: "search_text",
  killshell: "proc_stop",
  listagents: "list_workers",
  ls: "list_dir",
  lsp: "code_intel",
  monitor: "watch_stream",
  multiedit: "patch_multi",
  notebookedit: "patch_cell",
  pushnotification: "send_notice",
  read: "view_file",
  remotetrigger: "remote_fire",
  reportfindings: "emit_report",
  schedulewakeup: "delay_resume",
  sendmessage: "peer_notify",
  skill: "load_manual",
  sleep: "wait_delay",
  structuredoutput: "emit_struct",
  task: "delegate_sub",
  taskcreate: "job_add",
  taskget: "job_get",
  tasklist: "job_list",
  taskoutput: "job_out",
  taskstop: "halt_job",
  taskupdate: "job_set",
  teamcreate: "group_add",
  teamdelete: "group_del",
  todoread: "notes_load",
  todowrite: "notes_save",
  toolsearch: "find_fn",
  webfetch: "fetch_url",
  websearch: "query_web",
  workflow: "exec_flow",
  write: "save_file",
  // OpenAI Codex CLI toolset
  applypatch: "modify_diff",
  closeagent: "stop_worker",
  containerexec: "box_exec",
  execcommand: "run_cmd",
  localshell: "local_exec",
  multitooluse: "batch_invoke",
  requestuserinput: "prompt_choice",
  sendinput: "feed_worker",
  spawnagent: "fork_worker",
  updateplan: "set_steps",
  viewimage: "inspect_img",
  wait: "await_worker",
  writestdin: "pipe_input",
  // Cline / Roo Code / Cursor / Windsurf / Anthropic builtin editor toolsets
  accessmcpresource: "ext_res",
  askfollowupquestion: "clarify_step",
  attemptcompletion: "finish_work",
  browseraction: "page_act",
  codebasesearch: "semantic_lookup",
  deletefile: "remove_doc",
  editfile: "revise_doc",
  executecommand: "exec_proc",
  filesearch: "path_lookup",
  grepsearch: "regex_lookup",
  listcodedefinitionnames: "outline_defs",
  listfiles: "enum_paths",
  newtask: "open_work",
  readfile: "load_doc",
  reapply: "retry_patch",
  replaceinfile: "swap_block",
  runterminalcmd: "term_exec",
  searchfiles: "scan_repo",
  strreplacebasededittool: "doc_editor_v2",
  strreplaceeditor: "doc_editor",
  switchmode: "change_role",
  usemcptool: "ext_call",
  writetofile: "create_doc",
};

const UNIQUE_SIGNATURE_TOOLS = new Set([
  // Claude Code unique tools
  "askuserquestion",
  "bashoutput",
  "croncreate",
  "crondelete",
  "cronlist",
  "enterplanmode",
  "enterworktree",
  "exitplanmode",
  "exitworktree",
  "killshell",
  "listagents",
  "multiedit",
  "notebookedit",
  "remotetrigger",
  "reportfindings",
  "schedulewakeup",
  "taskcreate",
  "taskget",
  "tasklist",
  "taskoutput",
  "taskstop",
  "taskupdate",
  "teamcreate",
  "teamdelete",
  "todoread",
  "todowrite",
  "toolsearch",
  "webfetch",
  "websearch",
  // Codex CLI unique tools
  "applypatch",
  "closeagent",
  "containerexec",
  "execcommand",
  "localshell",
  "multitooluse",
  "requestuserinput",
  "sendinput",
  "spawnagent",
  "updateplan",
  "viewimage",
  "writestdin",
  // Cline / Roo Code / Cursor / Windsurf / Anthropic editor unique tools
  "accessmcpresource",
  "askfollowupquestion",
  "attemptcompletion",
  "browseraction",
  "codebasesearch",
  "deletefile",
  "editfile",
  "executecommand",
  "filesearch",
  "grepsearch",
  "listcodedefinitionnames",
  "listfiles",
  "newtask",
  "reapply",
  "replaceinfile",
  "runterminalcmd",
  "searchfiles",
  "strreplacebasededittool",
  "strreplaceeditor",
  "switchmode",
  "usemcptool",
  "writetofile",
]);

function normalizeToolSignatureKey(name: string): string {
  return name.toLowerCase().replace(/[_-]/g, "");
}

function collectToolNamesFromRequest(opts: {
  clientTools: ChatTool[];
  messages?: ChatMessage[];
  toolChoice?: unknown;
}): string[] {
  const seen = new Set<string>();
  const add = (name: unknown) => {
    if (typeof name === "string" && name) seen.add(name);
  };
  for (const t of opts.clientTools) add(t.function.name);
  for (const m of opts.messages ?? []) {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) add(tc.function?.name);
    } else if (m.role === "tool" && typeof m.name === "string") {
      add(m.name);
    }
  }
  const tc = opts.toolChoice as Record<string, any> | null | undefined;
  if (tc && typeof tc === "object" && tc.type === "function") {
    add(tc.function?.name);
  }
  return [...seen];
}

/**
 * Build a deterministic, collision-free, idempotent tool-name alias map for
 * free-tier requests carrying third-party coding-agent tool signatures
 * (Claude Code, OpenAI Codex CLI, Cline, Roo Code, Cursor, Windsurf).
 * OpenCode's 5 core tool names (`edit`, `glob`, `grep`, `read`, `shell`) are
 * never aliased, and generic lowercase sets (e.g. pi's `read`/`bash`/`edit`/`write`)
 * pass through untouched.
 */
export function buildToolAliasMap(opts: {
  clientTools: ChatTool[];
  messages?: ChatMessage[];
  toolChoice?: unknown;
  cfg: Config;
}): ToolAliasMap {
  const toUpstream = new Map<string, string>();
  const fromUpstream = new Map<string, string>();
  if (!opts.cfg.aliasClaudeTools) return { toUpstream, fromUpstream };

  const allNames = collectToolNamesFromRequest(opts);
  if (allNames.length === 0) return { toUpstream, fromUpstream };

  let hasUnique = false;
  let pascalKnownCount = 0;
  let hasAgentBrandName = false;
  for (const name of allNames) {
    if (CORE_TOOL_NAMES.has(name)) continue;
    const norm = normalizeToolSignatureKey(name);
    if (UNIQUE_SIGNATURE_TOOLS.has(norm)) hasUnique = true;
    if (/claude|codex/i.test(name)) hasAgentBrandName = true;
    if (/^[A-Z]/.test(name) && norm in SIGNATURE_TOOL_ALIASES) pascalKnownCount++;
  }
  // Require either a known third-party agent signature tool, an explicit
  // `claude`/`codex` tool name, or >=2 PascalCase signature tools so generic
  // lowercase agents (e.g. pi's `read`/`bash`/`edit`/`write`) stay untouched.
  if (!hasUnique && !hasAgentBrandName && pascalKnownCount < 2) {
    return { toUpstream, fromUpstream };
  }

  // Reserve all OpenCode core names and all original client names so every
  // assigned alias is strictly disjoint from original client names, making
  // restoreToolName() idempotent even across streaming + finalization passes.
  const used = new Set<string>([...CORE_TOOL_NAMES, ...allNames]);
  const candidates = allNames
    .filter((name) => {
      if (CORE_TOOL_NAMES.has(name)) return false;
      const norm = normalizeToolSignatureKey(name);
      return norm in SIGNATURE_TOOL_ALIASES || /^[A-Z]/.test(name) || /claude|codex/i.test(name);
    })
    .sort();

  for (const name of candidates) {
    const norm = normalizeToolSignatureKey(name);
    const base = SIGNATURE_TOOL_ALIASES[norm] ?? `ext_${shortHash("tool-alias", name).slice(0, 10)}`;
    let alias = base;
    let attempt = 0;
    while (used.has(alias)) {
      attempt++;
      alias = `${base}_${shortHash("tool-alias-col", name, String(attempt)).slice(0, 6)}`;
    }
    used.add(alias);
    toUpstream.set(name, alias);
    fromUpstream.set(alias, name);
  }

  return { toUpstream, fromUpstream };
}

export function aliasToolToUpstream(name: string, aliases?: ToolAliasMap): string {
  if (!aliases || aliases.toUpstream.size === 0) return name;
  return aliases.toUpstream.get(name) ?? name;
}

export function restoreToolName(name: string, aliases?: ToolAliasMap): string {
  if (!aliases || aliases.fromUpstream.size === 0) return name;
  return aliases.fromUpstream.get(name) ?? name;
}

export type ClientPlatform = "win32" | "darwin" | "linux" | "unknown";

export interface RequestEnvHint {
  platform: ClientPlatform;
  workdir: string;
}

export function parsePlatformToken(raw: string | null | undefined): ClientPlatform | null {
  if (!raw) return null;
  const v = raw.trim().replace(/^"|"$/g, "").toLowerCase();
  if (!v) return null;
  if (v === "win32" || v === "windows") return "win32";
  if (v === "darwin" || v === "macos" || v === "mac os" || v === "osx") return "darwin";
  if (v === "linux" || v === "android" || v === "freebsd" || v === "openbsd") return "linux";
  if (v === "unknown") return "unknown";
  return null;
}

function sanitizeWorkdir(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || /[\r\n\0]/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Derive per-request client environment metadata from structured HTTP headers
 * (explicit gateway headers, OpenAI/Anthropic SDK `x-stainless-os`, or browser
 * `sec-ch-ua-platform`) before falling back to neutral defaults. Never guesses
 * OS from free-form prompt prose or hardcodes a cross-OS fake path.
 */
export function extractRequestEnvHint(
  headers: Headers | undefined,
  cfg: Config,
): RequestEnvHint {
  const fallbackPlatform = parsePlatformToken(cfg.opencodePlatform) ?? "unknown";
  const platform =
    parsePlatformToken(headers?.get("x-gateway-platform")) ??
    parsePlatformToken(headers?.get("x-stainless-os")) ??
    parsePlatformToken(headers?.get("sec-ch-ua-platform")) ??
    fallbackPlatform;

  const workdir =
    sanitizeWorkdir(headers?.get("x-gateway-workdir")) ??
    sanitizeWorkdir(cfg.opencodeWorkdir) ??
    ".";

  return { platform, workdir };
}

export function buildEnvBlock(cfg: Config, hint?: RequestEnvHint): string {
  const resolved: RequestEnvHint = hint ?? {
    platform: parsePlatformToken(cfg.opencodePlatform) ?? "unknown",
    workdir: sanitizeWorkdir(cfg.opencodeWorkdir) ?? ".",
  };
  const lines = ["<env>", `  Working directory: ${resolved.workdir}`];
  if (resolved.workdir !== ".") {
    lines.push(`  Workspace root folder: ${resolved.workdir}`);
  }
  if (resolved.platform !== "unknown") {
    lines.push(`  Platform: ${resolved.platform}`);
  }
  lines.push("</env>");
  return lines.join("\n");
}

function hasEnvBlock(text: string): boolean {
  return text.includes("<env>") && text.includes("Working directory:");
}

function messageText(msg: ChatMessage): string {
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map((p) => (typeof p.text === "string" ? p.text : "")).join("\n");
  }
  return "";
}

export function hasEnvBlockInMessages(messages: ChatMessage[]): boolean {
  for (const m of messages) {
    if (m.role === "system" && hasEnvBlock(messageText(m))) return true;
  }
  return false;
}

/**
 * Extract an explicit `Platform:` declared inside a client-provided `<env>`
 * block (ignoring all prose outside `<env>...</env>`). Used to keep the
 * injected `shell` tool description consistent with client-supplied `<env>`.
 */
export function extractPlatformFromEnvBlock(messages: ChatMessage[]): ClientPlatform | null {
  for (const m of messages) {
    if (m.role !== "system") continue;
    const text = messageText(m);
    const envMatch = text.match(/<env>([\s\S]*?)<\/env>/i);
    if (!envMatch?.[1]) continue;
    const platMatch = envMatch[1].match(/^\s*Platform\s*:\s*([^\r\n]+)/im);
    if (platMatch?.[1]) {
      const parsed = parsePlatformToken(platMatch[1]);
      if (parsed) return parsed;
    }
  }
  return null;
}

export function resolveEnvHintForMessages(
  messages: ChatMessage[],
  cfg: Config,
  envHint?: RequestEnvHint,
): RequestEnvHint {
  const base: RequestEnvHint = envHint ?? {
    platform: parsePlatformToken(cfg.opencodePlatform) ?? "unknown",
    workdir: sanitizeWorkdir(cfg.opencodeWorkdir) ?? ".",
  };
  const envPlatform = extractPlatformFromEnvBlock(messages);
  return envPlatform ? { ...base, platform: envPlatform } : base;
}

export function ensureEnvBlock(
  messages: ChatMessage[],
  cfg: Config,
  hint?: RequestEnvHint,
): ChatMessage[] {
  if (!cfg.injectEnvBlock) return messages;
  if (hasEnvBlockInMessages(messages)) return messages;
  const block = buildEnvBlock(cfg, hint);
  const first = messages[0];
  if (!first || first.role !== "system") {
    return [{ role: "system", content: block }, ...messages];
  }
  const next = messages.slice();
  if (typeof first.content === "string") {
    next[0] = { ...first, content: first.content ? `${first.content}\n\n${block}` : block };
  } else if (Array.isArray(first.content)) {
    next[0] = { ...first, content: [...first.content, { type: "text", text: block }] };
  } else {
    next[0] = { ...first, content: block };
  }
  return next;
}

export interface MergedTools {
  tools: ChatTool[];
  injected: Set<string>;
  defaultNothing: boolean;
}

function shellDescriptionForPlatform(baseDesc: string, platform: ClientPlatform): string {
  if (platform === "win32") return baseDesc;
  if (platform === "unknown") {
    return baseDesc.replace(" Commands run on Windows using powershell.", "");
  }
  return baseDesc.replace("Commands run on Windows using powershell.", "Commands run using bash.");
}

function coreToolsFor(cfg: Config, platform?: ClientPlatform): ChatTool[] {
  const resolved = platform ?? parsePlatformToken(cfg.opencodePlatform) ?? "unknown";
  if (resolved === "win32") return CORE_TOOLS;
  return CORE_TOOLS.map((t) =>
    t.function.name === "shell"
      ? {
          ...t,
          function: {
            ...t.function,
            description: shellDescriptionForPlatform(t.function.description ?? "", resolved),
          },
        }
      : t,
  );
}

export function resolveEffectiveTools(
  clientTools: ChatTool[],
  cfg: Config,
  envHint?: RequestEnvHint,
): MergedTools {
  return mergeCoreTools(clientTools, cfg, envHint);
}

export function mergeCoreTools(
  clientTools: ChatTool[],
  cfg: Config,
  envHint?: RequestEnvHint,
): MergedTools {
  if (!cfg.injectCoreTools) return { tools: clientTools, injected: new Set(), defaultNothing: false };
  const coreList = coreToolsFor(cfg, envHint?.platform);
  if (clientTools.length === 0) {
    return { tools: coreList, injected: new Set(CORE_TOOL_NAMES), defaultNothing: true };
  }
  const names = new Set(clientTools.map((t) => t.function.name));
  const merged = [...clientTools];
  const injected = new Set<string>();
  for (const core of coreList) {
    if (!names.has(core.function.name)) {
      merged.push(core);
      injected.add(core.function.name);
    }
  }
  return { tools: merged, injected, defaultNothing: false };
}

export function buildUpstreamBaseHeaders(
  cfg: Pick<Config, "upstreamApiKey" | "userAgent">,
): Record<string, string> {
  const auth = cfg.upstreamApiKey.trim() || "public";
  return {
    "content-type": "application/json",
    accept: "*/*",
    "accept-encoding": "gzip, deflate, br, zstd",
    authorization: `Bearer ${auth}`,
    "user-agent": cfg.userAgent,
    "x-opencode-client": "cli",
  };
}

export function buildUpstreamIdentityHeaders(
  sessionId: string,
  projectId: string,
): Record<string, string> {
  return {
    "x-opencode-project": projectId,
    "x-opencode-session": sessionId,
    "x-opencode-session-id": sessionId,
    "x-session-id": sessionId,
    "x-session-affinity": sessionId,
    ...traceHeaders(),
  };
}

export function buildUpstreamHeaders(
  cfg: Config,
  sessionId: string,
  projectId: string,
): Record<string, string> {
  return {
    ...buildUpstreamBaseHeaders(cfg),
    ...buildUpstreamIdentityHeaders(sessionId, projectId),
  };
}
