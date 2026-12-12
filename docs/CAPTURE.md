# 重新擷取 OpenCode CLI 的 wire fingerprint

上游 gate 會隨版本調整。當 `probe-upstream --infer` 回 403 `FreeTierError`，或你更新 OpenCode 後想確認 fingerprint，最可靠的方法是**用官方 CLI 打一個本地 capture server**，看它實際送出的標頭與 body。

## 1. 原理

OpenCode 的 provider 設定可以覆寫 `baseURL`。把它指向本機 HTTP server，CLI 就會把真正的請求送來；我們只記錄，不回上游。這不會消耗免費 quota，也不會經過 TLS。

## 2. Capture server

在暫存目錄建立 `capture.ts`：

```ts
import { appendFileSync } from "node:fs";

const LOG = "./requests.log";

Bun.serve({
  port: 18099,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    const body = await req.text();
    appendFileSync(
      LOG,
      JSON.stringify(
        {
          at: new Date().toISOString(),
          method: req.method,
          path: url.pathname,
          headers: Object.fromEntries(req.headers),
          body: body ? JSON.parse(body) : null,
        },
        null,
        2,
      ) + "\n---\n",
    );

    if (url.pathname.endsWith("/models")) {
      return Response.json({
        object: "list",
        data: [
          {
            id: "deepseek-v4.1-flash-free",
            object: "model",
            name: "Capture",
            limit: { context: 200000, output: 32000 },
            capabilities: { tools: true, input: ["text"] },
          },
        ],
      });
    }

    const chunk = (delta: object, finish: string | null = null) => ({
      id: "chatcmpl-capture",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "deepseek-v4.1-flash-free",
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
    const sse =
      [
        chunk({ role: "assistant", content: "" }),
        chunk({ content: "pong" }),
        chunk({}, "stop"),
      ]
        .map((c) => `data: ${JSON.stringify(c)}\n\n`)
        .join("") + "data: [DONE]\n\n";

    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  },
});
```

啟動：

```bash
bun run capture.ts
```

## 3. 專案設定

在一個暫存目錄建立 `opencode.json`：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "opencode": {
      "settings": {
        "baseURL": "http://127.0.0.1:18099/v1"
      }
    }
  }
}
```

執行：

```bash
opencode run --standalone --auto -m opencode/deepseek-v4.1-flash-free "Reply with exactly: pong"
```

`requests.log` 會有兩個請求：第一個是 session title 生成，第二個才是主請求。看第二個。

## 4. 2026-12 / OpenCode 2.4.3 的觀測結果

### 4.1 標頭

```http
accept: */*
accept-encoding: gzip, deflate, br, zstd
authorization: Bearer public
b3: <trace>-<span>-1-<parent>
connection: keep-alive
content-type: application/json
user-agent: opencode/latest/2.4.3/cli
x-opencode-client: cli
x-opencode-project: <40 hex>
x-opencode-session: ses_<12 hex><14 base62>
x-opencode-session-id: ses_<12 hex><14 base62>
x-session-affinity: ses_<12 hex><14 base62>
x-session-id: ses_<12 hex><14 base62>
traceparent: 00-<trace>-<span>-01
```

注意：

- 沒有 `x-opencode-version`（舊版/第三方實作可能有）。
- `x-opencode-project` 是 40 hex，不是 UUID。
- session 有四個重複的標頭（session / session-id / x-session-id / x-session-affinity），值相同。
- `b3` 與 `traceparent` 是 OpenTelemetry 形狀。

### 4.2 Body（主請求）

```json
{
  "model": "deepseek-v4.1-flash-free",
  "messages": [
    { "role": "system", "content": "You are an AI agent running in OpenCode...\n\n<env>\n  Working directory: ...\n  Workspace root folder: ...\n  Is directory a git repo: no\n  Platform: win32\n</env>" },
    { "role": "user", "content": "Reply with exactly: pong" }
  ],
  "tools": [
    { "type": "function", "function": { "name": "edit", "description": "...", "parameters": { "...": "..." } } },
    { "type": "function", "function": { "name": "glob", "description": "...", "parameters": { "...": "..." } } },
    { "type": "function", "function": { "name": "grep", "description": "...", "parameters": { "...": "..." } } },
    { "type": "function", "function": { "name": "read", "description": "...", "parameters": { "...": "..." } } },
    { "type": "function", "function": { "name": "shell", "description": "...", "parameters": { "...": "..." } } }
  ],
  "stream": true,
  "stream_options": { "include_usage": true },
  "max_completion_tokens": 32000
}
```

重點：

- core tools 至少包含 `shell`、`edit`、`glob`、`grep`、`read`。
- system 內有 `<env>` 與 `Working directory:`。
- 一律 `stream: true`，`stream_options.include_usage: true`。
- 用 `max_completion_tokens`。
- title 生成請求沒有 tools，也沒有 `<env>`；主推論請求則同時帶 `<env>` 與 core tools。Gateway 預設依每筆請求的結構化標頭動態對齊平台並使用中性預設，避免跨 OS 上下文污染。

### 4.3 專案 ID

`x-opencode-project` 不是簡單的 path SHA-1/SHA-256；它可能來自 OpenCode 的 project store。Gateway 不需要重現精確值，只要格式正確（40 hex）且穩定。若你之後發現 gate 會比對特定 project，請把 capture 到的值放進設定（目前 gateway 用 `OPENCODE_WORKDIR` 生成）。

## 5. 更新 identity

Capture 後，對照 `src/identity.ts`：

- `CORE_TOOLS`：新增/修改 schema（`shell` 描述依每筆請求平台動態對齊）。
- `extractRequestEnvHint` / `buildEnvBlock`：逐請求 `<env>` 標頭解析與中性預設。
- `buildUpstreamHeaders`：標頭名稱/順序。
- `src/config.ts` 的 `OPENCODE_VERSION`。
- `src/util/ids.ts` 的 session ID 演算法（若格式變了）。

跑：

```bash
bun run probe -- --infer
bun test
```

若 `--infer` 回 200 且有 completion，代表 fingerprint 仍有效。
