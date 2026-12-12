# API 相容性與行為

這份文件說明 gateway 對 OpenAI Responses / Anthropic Messages 的實際處理。功能取捨的總表在 [FEASIBILITY.md](FEASIBILITY.md)。

---

## 1. 認證

- OpenAI 風格：`Authorization: Bearer <key>`
- Anthropic 風格：`x-api-key: <key>`（也接受 Bearer）
- 若 `API_KEYS` 為空且 `ALLOW_NO_AUTH=1`：不驗證（只適合 loopback）。
- 若 `API_KEYS` 非空：所有 `/v1/*` 都要帶其中一個 key。
- `/admin/*` 需要 `ADMIN_TOKEN`，用 `Authorization: Bearer` 或 `x-admin-token`。

回應會帶：

- `x-request-id`（OpenAI 風格）
- `request-id`（Anthropic 風格，兩者都設）
- `x-upstream-model`
- `x-egress-route`
- `x-egress-ip`（若有 probe 到）
- `x-gateway-attempts`

---

## 2. Session 與上游 identity

### 2.1 Session key 的來源（優先序）

**Responses**

1. `previous_response_id` → 沿用先前 response 的 session。
2. `x-gateway-session` / `x-session-id` / `x-opencode-session` header。
3. `conversation` id。
4. fallback：`api key + model + instructions + 第一則 user 訊息 + prompt_cache_key/user/safety_identifier` 的 hash。

**Messages**

1. `x-gateway-session` / `x-session-id` / `x-opencode-session`。
2. `metadata.user_id`。
3. fallback：`api key + model + system + 第一則 user 訊息` 的 hash。

同一個 session key → 同一個 `ses_...` 上游 ID、同一個 project hash、同一個 egress route（除非故障）。這讓 prompt/affinity 穩定，也讓 quota 記帳不會把同一對話拆散。

### 2.2 上游 identity

- `Authorization: Bearer <UPSTREAM_API_KEY>`（預設 `public`）
- `User-Agent: opencode/latest/<OPENCODE_VERSION>/cli`
- `x-opencode-client: cli`
- `x-opencode-project`: 40 hex，從 `OPENCODE_WORKDIR` 穩定生成
- `x-opencode-session`, `x-opencode-session-id`, `x-session-id`, `x-session-affinity`: 同一個 `ses_...`
- `b3`, `traceparent`: 每次請求新生成
- Body 預設依請求標頭（`x-gateway-platform`、`x-gateway-workdir`、`x-stainless-os`、`sec-ch-ua-platform`）動態對齊 `<env>` 與 core tools（`shell`, `edit`, `glob`, `grep`, `read`）；客戶端自帶 `<env>` 時原樣透傳，無標頭時維持中性 `.` / 無 OS 假設；付費上游可設 `INJECT_ENV_BLOCK=0`、`INJECT_CORE_TOOLS=0` 關閉

---

## 3. OpenAI Responses

### 3.1 建立

`POST /v1/responses`

必要：`model`、`input`（或 `instructions` + input）。

```json
{
  "model": "deepseek-v4.1-flash-free",
  "input": "hello",
  "stream": false,
  "max_output_tokens": 512,
  "tools": [
    {
      "type": "function",
      "name": "get_weather",
      "description": "Get weather",
      "parameters": { "type": "object", "properties": { "city": { "type": "string" } } }
    }
  ]
}
```

行為：

- `input` 字串 → user message；items 支援 `input_image`、`input_file`（純文字或支援的 `data:image/*`；PDF/二進位/`file_id` 回 400）。
- `function_call_output` / `custom_tool_call_output` 中的 `input_image`/`image_url`/`image` 會抽離並合併到緊接的 `user` 多模態訊息（僅支援 `image/png`、`image/jpeg`、`image/gif`、`image/webp`，且需目標模型具 vision 能力）。
- `instructions` → system message。
- `store` 預設 true；存 SQLite，供 `previous_response_id` / `GET` 使用。
- `background: true` → 立即回 `status:"queued"`，背景執行；用 `GET /v1/responses/:id` 輪詢。
- `stream: true` → SSE。
- `background + stream` → 400。
- `background + store:false` → 400（背景任務必須可查詢）。

### 3.2 串流事件順序（典型）

```text
response.created
response.in_progress
response.output_item.added          (message)
response.content_part.added
response.output_text.delta
response.output_text.done
response.content_part.done
response.output_item.done
response.completed
```

有 reasoning 時，在 message 之前：

```text
response.output_item.added          (reasoning)
response.reasoning_summary_part.added
response.reasoning_summary_text.delta ...
response.reasoning_summary_text.done
response.reasoning_summary_part.done
response.output_item.done
```

有 function call 時：

```text
response.output_item.added          (function_call)
response.function_call_arguments.delta ...
response.function_call_arguments.done
response.output_item.done
```

有 custom tool 時：`response.custom_tool_call_input.delta` / `.done`。兩者都是拆開後的 raw input，不會把內部的 `{"input":"..."}` JSON 包裝流給 client。

`sequence_number` 從 0 單調遞增。

### 3.3 非串流物件

回應包含 OpenAI SDK 目前需要的欄位：

```json
{
  "id": "resp_...",
  "object": "response",
  "created_at": 1796943502,
  "status": "completed",
  "model": "<client 請求的 model>",
  "output": [
    {
      "id": "msg_...",
      "type": "message",
      "role": "assistant",
      "content": [{ "type": "output_text", "text": "pong", "annotations": [] }],
      "status": "completed"
    }
  ],
  "output_text": "pong",
  "usage": {
    "input_tokens": 77,
    "input_tokens_details": { "cached_tokens": 0, "cache_write_tokens": 0 },
    "output_tokens": 4,
    "output_tokens_details": { "reasoning_tokens": 0 },
    "total_tokens": 81
  }
}
```

其他欄位（`metadata`, `store`, `temperature`, `tools`, `tool_choice`, `truncation`, `conversation`, `reasoning`, `text`, `max_output_tokens`, `previous_response_id`, `parallel_tool_calls`, `service_tier`, `safety_identifier`, `prompt_cache_key`, `user`）會盡量回填。

### 3.4 狀態

- `completed`：正常結束。
- `incomplete` + `incomplete_details.reason = "max_output_tokens"`：上游 `finish_reason=length`。
- `failed` + `error`：上游串流錯誤或 gateway 錯誤。
- `cancelled`：`POST /:id/cancel` 或 client abort。

### 3.5 工具

- Function tool：完整支援，參數以 JSON string 回傳。
- Custom tool：包成 `input:string` 的 function；輸出轉回 `custom_tool_call`，`input` 會從 `{input:...}` 拆出。
- 注入的 core tools 若被模型呼叫，且 client 沒有同名 tool，gateway 會把它當一般 tool call 回傳嗎？

  **不會。** Gateway 只會把 client 有定義的 tool 或 custom tool 放進 output；注入的 core tools 只用來滿足上游 gate。若模型無視 `tool_choice:"none"` 呼叫 core tool，該 call 會被丟棄（可能導致空回覆）。這是為了不讓 client 看到幽靈工具；被丟棄的 call 也不會寫進 `previous_response_id` 的 context，避免下一輪送出沒有對應 tool result 的 assistant `tool_calls`。

### 3.6 `previous_response_id`

- 只支援 gateway 自己保存的 response（`store=true`）。
- 會載入先前 context（user/assistant/tool messages），再附加新 input。
- 新的 `instructions` 會取代先前的 system instructions（符合 OpenAI 行為）。
- 找不到 → 404。
- 不支援跨機器/跨資料庫。

### 3.7 `conversation`

- 接受字串 id 或 `{id}`。
- 本地保存 input/output items；下一次同 conversation 會自動載入。
- 不是 OpenAI 的 conversation 物件；沒有 list/update/delete API。

### 3.8 檢索/取消/刪除

- `GET /v1/responses/:id`：回傳保存的 response。
- `DELETE /v1/responses/:id`：刪除；背景任務會 abort。
- `POST /v1/responses/:id/cancel`：abort，status 改 `cancelled`。
- `GET /v1/responses/:id/input_items`：回傳正規化 input items；`has_more:false`。
- `POST /v1/responses/input_tokens`：估算；物件 `{object:"response.input_tokens", input_tokens}`。

---

## 4. Anthropic Messages

### 4.1 建立

`POST /v1/messages`

必要：`model`、`max_tokens`、`messages`。

```json
{
  "model": "claude-sonnet-4-5",
  "max_tokens": 512,
  "system": "You are helpful.",
  "messages": [{ "role": "user", "content": "hello" }],
  "stream": false
}
```

- `model` 會映射；`claude-*` 預設落到 `DEFAULT_MODEL`（除非 `MODEL_MAP` 指定）。
- `max_tokens` 會 cap 到模型 output limit。
- `system` 可為 string 或 text blocks；`cache_control` 忽略。
- `stream` → Anthropic SSE。
- `container` / `mcp_servers` / `context_management` → 400。
- `top_k` → 忽略。
- `stop_sequences` → Chat `stop`，最多 4 個。
- `thinking` → `reasoning_effort`；輸出 thinking block，signature 為 HMAC 合成。
- `tool_choice.disable_parallel_tool_use` → `parallel_tool_calls:false`。

### 4.2 串流事件順序

```text
message_start
content_block_start        (index 0, thinking 或 text 或 tool_use)
content_block_delta        (thinking_delta / text_delta / input_json_delta / signature_delta)
content_block_stop
... 其他 block ...
message_delta              (stop_reason, usage)
message_stop
```

- `message_start.message.usage.input_tokens` 是估算；`message_delta.usage` 會帶上游實際值（若有）。
- `input_json_delta` 是緩衝後一次送完整 JSON；SDK 可正常解析。平行 tool call 會先全部緩衝，於 `finish()` 依序送出，避免參數交錯。
- `signature_delta` 是 gateway 合成；不是 Anthropic 簽章。
- 錯誤時送 `event: error` + `{type:"error",error:{...}}`，不送 `message_stop`。

### 4.3 非串流物件

```json
{
  "id": "msg_...",
  "type": "message",
  "role": "assistant",
  "model": "<client 請求的 model>",
  "content": [{ "type": "text", "text": "pong" }],
  "stop_reason": "end_turn",
  "stop_sequence": null,
  "stop_details": null,
  "container": null,
  "diagnostics": null,
  "usage": {
    "input_tokens": 77,
    "output_tokens": 4,
    "cache_creation_input_tokens": 0,
    "cache_read_input_tokens": 0,
    "cache_creation": null,
    "inference_geo": null,
    "output_tokens_details": { "reasoning_tokens": 0 }
  }
}
```

`stop_reason` 映射：

- `end_turn`：正常停止
- `max_tokens`：`finish_reason=length`
- `tool_use`：有 tool call
- `refusal`：`content_filter`

### 4.4 Content blocks

- `text`、`image`（base64/url；僅支援 `image/png`、`image/jpeg`、`image/gif`、`image/webp`，且需模型具 vision 能力）、`document`（純文字/url）支援。
- `tool_use` / `tool_result` 支援；`tool_result` 內的 `image` 區塊會抽離並合併到緊接的 `user` 多模態訊息。
- `thinking` / `redacted_thinking` 不回放。
- 任何 server tool block → 400。
- PDF/二進位 document → 400，請 client 先抽文字。

### 4.5 `count_tokens`

`POST /v1/messages/count_tokens`

- 以 `estimateTokens`（CJK 1 char/token，其他 ~4 chars/token）+ message/tool overhead 估算。
- 不是 Anthropic tokenizer；不要用它做精確計費。
- 回 `{input_tokens: number}`。

### 4.6 Batches

`POST /v1/messages/batches` 回 501 `unsupported_feature`。沒有批次佇列；請 client 自行排隊。

---

## 5. 模型列表

`GET /v1/models`

- 若帶 `anthropic-version` header → Anthropic 格式：
  ```json
  { "data": [{ "id": "...", "type": "model", "display_name": "...", "created_at": "..." }], "has_more": false }
  ```
- 否則 OpenAI 格式：
  ```json
  { "object": "list", "data": [{ "id": "...", "object": "model", "owned_by": "opencode", "limit": {...} }] }
  ```
- 目錄來源：`UPSTREAM_MODELS_URL`（預設 `https://opencode.ai/zen/v1/models`），10 分鐘刷新；`vision` 會讀取 `modalities.input`（優先）或 `capabilities.input` 中的 `image`／`image/*` MIME 類型。
- `FREE_MODELS_ONLY=1` 只保留 `*-free` 與 `big-pickle`。
- 若目錄抓取失敗，使用內建 fallback 清單。

`GET /v1/models/:id`：單一模型；找不到 404。

---

## 6. 錯誤格式

### OpenAI 風格

```json
{
  "error": {
    "message": "...",
    "type": "invalid_request_error",
    "param": null,
    "code": "unsupported_feature"
  }
}
```

### Anthropic 風格

```json
{
  "type": "error",
  "error": {
    "type": "invalid_request_error",
    "message": "..."
  }
}
```

常見 status：

| Status | 意義 |
|---|---|
| 400 | JSON/參數錯誤、unsupported feature、background+stream。 |
| 401 | API key 錯誤。 |
| 403 | 上游 fingerprint gate（`FreeTierError`）或權限。 |
| 404 | response/model 不存在。 |
| 413 | body 太大。 |
| 429 | 免費 quota 或 RPM/併發隔離限制；會帶 `Retry-After`。 |
| 499 | client 主動斷線（內部使用）。 |
| 500 | gateway bug。 |
| 501 | Batches 未實作。 |
| 502/503 | 上游/出口不可用。 |
| 529 | 上游 overloaded（若有）。 |

---

## 7. 串流取消

- Client 斷線 → `req.signal` abort → 上游 fetch abort → lease 以 499 釋放（不懲罰 route）。非串流請求也會傳遞 `req.signal`。
- 背景 response → `POST /:id/cancel` abort。
- 上游 200 但 body 不是有效 SSE（例如代理登入頁）或串流提前結束 → 視為 upstream failure，隔離該 route；client 收到 502 或 SSE `response.failed`。
- 串流已送 header 後不能改 HTTP status；錯誤會以 SSE `error` 或 `response.failed` 表達。

---

## 8. 已知差異

- `usage` 的 cache 欄位固定 0（免費上游沒有 Anthropic/OpenAI prompt cache 計費）。
- `service_tier` 固定 `default`。
- Responses 的 `output` 不會有 `web_search_call` / `file_search_call` / `code_interpreter_call` / `image_generation_call`。
- Anthropic thinking 的 `signature` 不是原廠簽章。
- `count_tokens` / `input_tokens` 是估算。
- `top_logprobs` / logprobs 為空。
- `max_output_tokens` / `max_tokens` 可能被模型 output limit 截斷；response 會標 `incomplete`（Responses）或 `max_tokens`（Anthropic）。
