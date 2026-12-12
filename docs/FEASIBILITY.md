# 可行性研究：OpenAI Responses × Anthropic Messages over OpenCode free tier

## 0. 結論

**「完整支援所有 OpenAI Responses 與 Anthropic Messages 功能」不可行。** 這不是翻譯層寫得不夠多，而是上游契約與模型能力缺少對應的機制：

1. 上游只有 **OpenAI Chat Completions**（`/chat/completions`），沒有 Responses API、Anthropic Messages、檔案 API、批次 API、prompt cache API、伺服器端工具執行環境。
2. 免費模型是第三方開源/ stealth 模型，沒有 OpenAI 的內建工具、Anthropic 的 thinking signature、citation、cache 計費、MCP connector。
3. OpenAI Responses 的 `previous_response_id`、`conversation`、`background` 是伺服器端狀態；Anthropic 的 `container`、`mcp_servers`、`context_management`、Batches 也是。Gateway 只能在本地用 SQLite **模擬**，不能與原廠行為完全一致。
4. 影音、PDF、檔案檢索、code interpreter、image generation、web search 等需要額外後端；本專案沒有把那些後端硬塞進來。

**可以做到的是**：核心文字生成、SSE 串流、function/custom tool calling、結構化輸出、多輪狀態（本地）、背景任務（本地）、Responses 檢索端點、Anthropic tool_use / thinking 區塊（簽章為合成）、`count_tokens` 近似值。對 Cursor、Claude Code、Codex、OpenAI/Anthropic SDK 的日常使用已足夠。

以下矩陣的標記：

- ✅ 原生/完整：客戶端看到標準行為。
- 🟡 模擬/部分：協議形狀正確，但語義或數字是近似/本地實作。
- ❌ 不支援：會回 `400 unsupported_feature` 或明確錯誤。

---

## 1. OpenAI Responses API

### 1.1 請求欄位

| 欄位 | 狀態 | 實作方式 / 限制 |
|---|---|---|
| `model` | ✅ | 免費模型目錄 + 別名；未知的 `gpt-*`/`claude-*` 可 fallback 到 `DEFAULT_MODEL`。 |
| `input`（string） | ✅ | 轉成一則 user message。 |
| `input`（items） | 🟡 | 支援 message、function_call、function_call_output、custom_tool_call(_output)、reasoning（忽略）、item_reference（有限）。 |
| `instructions` | ✅ | 轉成 system message；與 `previous_response_id` 併用時取代舊 instructions。 |
| `stream` | ✅ | 完整 SSE 事件序列（見 1.3）。 |
| `background` | 🟡 | 本地非同步任務 + SQLite 狀態；不是 OpenAI 的佇列。 |
| `store` | 🟡 | 本地保存；`false` 時不保存，`previous_response_id` 不可用。 |
| `previous_response_id` | 🟡 | 本地載入先前 context；跨機器/重啟資料庫不存在就 404。 |
| `conversation` | 🟡 | 本地 conversation item log；不是 OpenAI 的 conversation 物件。 |
| `max_output_tokens` | ✅ | 映射到 `max_completion_tokens`，上限取模型 output limit。 |
| `temperature` / `top_p` | ✅ | 直接轉送。 |
| `tools`（function） | ✅ | 轉成 Chat Completions function tools；client 定義優先。 |
| `tools`（custom） | 🟡 | 包成一個 `input:string` 的 function；輸出轉回 `custom_tool_call`。 |
| `tools`（web_search / file_search / code_interpreter / computer / image_generation / mcp / local_shell / apply_patch / shell） | ❌ | 上游沒有伺服器端工具；回 400。 |
| `tool_choice` | ✅ | `auto`/`none`/`required`/function/custom；`allowed_tools` 降級為 auto。 |
| `parallel_tool_calls` | ✅ | 轉送；模型是否遵守由上游決定。 |
| `max_tool_calls` | 🟡 | Gateway 截斷輸出中的 tool call 數量；上游仍可能已生成更多。 |
| `text.format`（text/json_object/json_schema） | ✅ | 轉成 `response_format`；模型支援度由上游決定。 |
| `reasoning.effort` | 🟡 | 轉成 `reasoning_effort`；`xhigh` → `high`，`minimal` → `low`。 |
| `reasoning.summary` | 🟡 | 把上游 `reasoning_content` 當 summary 串流；不是原生 summary 模型。 |
| `include`（encrypted_content 等） | ❌/🟡 | `reasoning.encrypted_content` 無法產生；其餘忽略。 |
| `truncation: auto` | 🟡 | 依估算 token 從最舊訊息裁切；不是精確 tokenizer。 |
| `metadata` | 🟡 | 原樣回傳/保存；不影響上游。 |
| `prompt_cache_key` | 🟡 | 只用來做 session affinity；沒有原生 prompt cache。 |
| `service_tier` | ❌ | 忽略；回應固定 `default`。 |
| `safety_identifier` / `user` | 🟡 | 轉成 Chat `user`（若上游接受）。 |
| `prompt`（hosted prompt template） | ❌ | 已棄用/需要 OpenAI hosted state；不支援。 |
| `top_logprobs` | ❌ | 上游 free 模型不提供；回 `[]`。 |
| `audio` / `modalities` | ❌ | 沒有音訊模型。 |
| `background + stream` | ❌ | 依 OpenAI 規則回 400。 |

### 1.2 輸入/輸出 item

| Item | 狀態 | 備註 |
|---|---|---|
| `message`（user/assistant/system/developer） | ✅ | developer → system；content 支援 text/image/file（有限）。 |
| `input_text` / `output_text` / `text` | ✅ | 合併成文字。 |
| `input_image`（URL/base64） | 🟡 | 轉成 Chat `image_url`；僅支援 `image/png`、`image/jpeg`、`image/gif`、`image/webp`，且需模型具 vision 能力。 |
| `input_file` | 🟡/❌ | 純文字檔與支援格式的 `data:image/*` 可內嵌；PDF/二進位檔或 `file_id` 回 400（請客戶端先抽文字）。 |
| `input_audio` | ❌ | 不支援。 |
| `function_call` | ✅ | 轉成 assistant `tool_calls`。 |
| `function_call_output` | ✅ | 轉成 `tool` message；內含的圖片會抽離並合併到緊接的 `user` 多模態訊息。 |
| `custom_tool_call(_output)` | 🟡 | 以 JSON `{input}` 包裝；輸出內的圖片同樣抽離為緊接的 `user` 訊息。 |
| `reasoning` | 🟡 | 不會回放給上游；只在輸出時把 `reasoning_content` 轉成 reasoning item。 |
| `item_reference` | 🟡 | 只能解析目前 `previous_response_id`/conversation 已知的 item。 |
| `local_shell_call` / `computer_call` / `web_search_call` / `file_search_call` / `image_generation_call` | ❌ | 沒有對應執行環境。 |
| `output_text`（response 欄位） | ✅ | 由 message item 串接。 |
| `refusal` | 🟡 | 上游若回 refusal 文字，轉成 output_text；沒有原生 refusal 分類。 |

### 1.3 串流事件

已實作並以 SDK 驗證：

- `response.created`
- `response.in_progress`
- `response.output_item.added`
- `response.content_part.added`
- `response.output_text.delta`
- `response.output_text.done`
- `response.content_part.done`
- `response.output_item.done`
- `response.reasoning_summary_part.added`
- `response.reasoning_summary_text.delta`
- `response.reasoning_summary_text.done`
- `response.reasoning_summary_part.done`
- `response.function_call_arguments.delta`
- `response.function_call_arguments.done`
- `response.custom_tool_call_input.delta`
- `response.custom_tool_call_input.done`
- `response.completed`
- `response.incomplete`
- `response.failed`
- `error`（stream 內）

未實作：`response.web_search_call.*`、`response.file_search_call.*`、`response.code_interpreter_call.*`、`response.image_gen_call.*`、`response.mcp_*`、`response.audio.*`、`response.refusal.*`、`response.output_text.annotation.added`。

### 1.4 狀態與端點

| 能力 | 狀態 | 說明 |
|---|---|---|
| `GET /v1/responses/:id` | ✅ | SQLite。 |
| `DELETE /v1/responses/:id` | ✅ | 刪除。 |
| `POST /v1/responses/:id/cancel` | ✅ | 中止背景任務。 |
| `GET /v1/responses/:id/input_items` | ✅ | 回傳正規化 input items。 |
| `POST /v1/responses/input_tokens` | 🟡 | 近似 token 數。 |
| 背景任務並行 | 🟡 | 目前沒有獨立 worker 佇列；每個 background 用一個 async task。 |
| TTL | ✅ | `RESPONSE_TTL_MS`，預設 7 天。 |

---

## 2. Anthropic Messages API

### 2.1 請求欄位

| 欄位 | 狀態 | 實作方式 / 限制 |
|---|---|---|
| `model` | ✅ | 免費模型 + 別名；`claude-*` 可 fallback。 |
| `max_tokens` | ✅ | 必填；映射到 `max_completion_tokens`，上限取模型 output。 |
| `messages` | ✅ | string 或 content blocks；見 2.2。 |
| `system` | ✅ | string 或 text blocks；`cache_control` 忽略。 |
| `stream` | ✅ | 完整 SSE 事件（見 2.3）。 |
| `temperature` / `top_p` | ✅ | 轉送。 |
| `top_k` | ❌ | Chat Completions 無對應；靜默忽略。 |
| `stop_sequences` | ✅/🟡 | 轉成 `stop`；Chat 通常最多 4 個，超過截斷。 |
| `metadata.user_id` | 🟡 | 轉成 Chat `user`；也用於 session affinity。 |
| `tools`（自訂） | ✅ | `input_schema` → function `parameters`。 |
| `tools`（server tools：web_search/web_fetch/code_execution/computer/text_editor/memory/tool_search） | ❌ | 上游沒有伺服器端工具；回 400。 |
| `tool_choice` | ✅ | `auto`/`any`/`tool`/`none`；`disable_parallel_tool_use` → `parallel_tool_calls:false`。 |
| `thinking`（enabled/adaptive） | 🟡 | 轉成 `reasoning_effort`；輸出 thinking block，signature 為 HMAC 合成。 |
| `thinking.budget_tokens` | 🟡 | 用於選 effort 與確保 upstream max tokens；不是精確預算。 |
| `cache_control` | ❌ | 忽略；usage 的 cache 欄位固定 0/null。 |
| `service_tier` | ❌ | 忽略。 |
| `container` | ❌ | 需要 Anthropic 容器；回 400。 |
| `mcp_servers` | ❌ | 需要 Anthropic MCP connector；回 400。 |
| `context_management` | ❌ | 需要 Anthropic 伺服器端上下文管理；回 400。 |
| `output_config.format` | 🟡 | 支援 json_schema/json_object → `response_format`。 |
| `output_config.effort` | 🟡 | 若存在可映射 reasoning effort；目前只讀 format。 |
| `metadata` 其他欄位 | 🟡 | 只使用 `user_id`。 |

### 2.2 Content blocks

| Block | 狀態 | 備註 |
|---|---|---|
| `text` | ✅ | 直接轉。 |
| `image`（base64/url） | 🟡 | 轉成 `image_url`；僅支援 `png`/`jpeg`/`gif`/`webp`，且需模型具 vision 能力。 |
| `document`（text/base64 text/url） | 🟡 | 文字可內嵌；PDF/二進位回 400。 |
| `tool_use` | ✅ | 轉成 assistant `tool_calls`。 |
| `tool_result` | ✅ | 轉成 `tool` message；`is_error` 加 `Error:` 前綴；內含的 `image` 區塊會抽離到緊接的 `user` 多模態訊息。 |
| `thinking` / `redacted_thinking` | 🟡/❌ | 不回放；輸出 thinking 的 signature 是合成的。 |
| `server_tool_use` / `web_search_tool_result` / `web_fetch_tool_result` / `code_execution_tool_result` / `bash_code_execution_tool_result` / `text_editor_code_execution_tool_result` / `container_upload` | ❌ | 沒有伺服器端工具。 |
| `citations` | ❌ | 上游沒有 citation 產生器。 |

### 2.3 串流事件

已實作並以 SDK 驗證：

- `message_start`
- `content_block_start`
- `content_block_delta`（`text_delta`、`thinking_delta`、`signature_delta`、`input_json_delta`）
- `content_block_stop`
- `message_delta`（`stop_reason`、`usage`）
- `message_stop`
- `ping`（SSE comment）
- `error`

注意：

- `input_json_delta` 目前是 **緩衝後一次送出完整 JSON**，確保 SDK 能解析；不是逐 token 串流。
- `signature_delta` 是 gateway 用 HMAC 產生的，不是 Anthropic 的簽章。Claude 客戶端通常只把它當 opaque 字串；若送回，gateway 會忽略 thinking block。
- `message_start.usage.input_tokens` 是估算；`message_delta.usage` 會帶上游實際 input/output（若上游有回）。

### 2.4 其他端點

| 端點 | 狀態 | 說明 |
|---|---|---|
| `POST /v1/messages/count_tokens` | 🟡 | 字元/CJK heuristic，非 Anthropic tokenizer。 |
| `GET /v1/models` | ✅ | 免費模型目錄（Anthropic 格式）。 |
| `POST /v1/messages/batches` | ❌ | 回 501；沒有批次佇列。 |
| Files API | ❌ | 無。 |

---

## 3. 免費模型能力（2026-12 目錄）

Gateway 會從 `https://opencode.ai/zen/v1/models` 動態抓取；以下是本次抓到的免費模型。`tools` 幾乎都是 true；`vision` 依 catalog 的 `modalities.input`（優先）或 `capabilities.input` 是否列出 `image`／`image/*` 判斷，名稱有 `VL` 不代表 catalog 一定開 image。

| 模型 | Context | Output | Tools | Vision | Reasoning |
|---|---:|---:|---|---|---|
| `big-pickle` | 200k | 32k | ✅ | ❌ | ✅ |
| `deepseek-v4.1-flash-free` | 200k | 32k | ✅ | ❌ | ✅ |
| `flint-v1.1-free` | 262k | 262k | ✅ | ❌ | ✅ |
| `hy4-flash-free` | 1M | 65k | ✅ | ❌ | ✅ |
| `iceman-free` | 262k | 131k | ✅ | ❌ | ✅ |
| `jev-1.13-free` | 64k | 32k | ✅ | ❌ | ❌ |
| `mimo-v2.6-flash-free` | 200k | 32k | ✅ | ❌ | ✅ |
| `muse-ember-1.1-free` | 1M | 270k | ✅ | ❌ | ✅ |
| `nemotron-3.5-lightning-free` | 262k | 262k | ✅ | ❌ | ✅ |
| `nemotron-3.5-super-vl-free` | 1M | 131k | ✅ | ❌* | ✅ |
| `seaglass-alpha-free` | 1M | 131k | ✅ | ❌ | ✅ |
| `subq-savant-1.4-free` | 4M | 4M | ✅ | ❌ | ✅ |

\* 名稱有 VL，但 catalog 當時只列 text；Gateway 以 catalog 的 `modalities.input`／`capabilities.input` 為準。若 catalog 加入 `image` 或 `image/*` MIME，`input_image` 會自動可用。

免費模型清單與限額是動態的；不要把上表當成長期合約。

---

## 4. 若要真的「完整支援」，需要什麼

1. **原生 Responses 上游**（OpenAI 或支援 Responses 的 gateway），或自己實作 Responses server。
2. **原生 Anthropic Messages 上游**，才有真正的 thinking signature、prompt caching、server tools、MCP、batches。
3. **工具後端**：web search、file search/vector store、code interpreter sandbox、image generation、computer use。
4. **檔案服務**：Files API、PDF 解析、影像/音訊處理。
5. **精確 tokenizer**：OpenAI/Anthropic 各自的 tokenizer 與 cache 計費。
6. **伺服器端狀態**：conversation、response、background queue、cancel、TTL、權限。
7. **觀測與計費**：usage、cache、rate limit、審計。

即使全部自己實作，也無法讓「第三方免費模型」產生 OpenAI/Anthropic 的原生語義；你會有兩個不同模型的行為差異。

---

## 5. 建議

- 日常 coding agent（Claude Code / Codex / Cursor）用 **核心 chat + tools + streaming** 就夠；本 gateway 已覆蓋。
- 需要 built-in tools / prompt caching / 精確計費 / 穩定 SLA：用 **OpenCode Console key**、**OpenCode Go**，或直接接 OpenAI/Anthropic。
- 需要 Responses 的 `background` / `previous_response_id`：本 gateway 的本地版可用，但不要把 response ID 當成跨機器永久識別。
- 需要 Anthropic thinking 的簽章驗證：不要依賴本 gateway；用原生 Anthropic。
