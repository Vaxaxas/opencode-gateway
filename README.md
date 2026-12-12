# opencode-gateway

把 OpenCode 免費模型接成兩個標準介面：

- **OpenAI Responses API**：`POST /v1/responses`、串流、工具呼叫、`previous_response_id`、背景任務、取消、查詢。
- **Anthropic Messages API**：`POST /v1/messages`、串流、工具呼叫、thinking 區塊、`count_tokens`。

上游是 OpenCode 的免費 Chat Completions 端點。Gateway 會重現 OpenCode CLI 2.4.x 的 wire fingerprint，並用一個 **egress pool** 把「每個工作階段 → 一個出口 IP」綁定，將免費額度依 IP 隔離，避免一個 IP 被過度使用。

> 先講結論：**核心協議可以完整運作，但「所有 OpenAI Responses / Anthropic Messages 功能」不可能 100% 完整支援。** 上游只說 Chat Completions，免費模型也沒有 Responses 的內建工具、Anthropic 的伺服器端工具、prompt caching、原生 thinking signature 等。完整矩陣與替代方案見 [docs/FEASIBILITY.md](docs/FEASIBILITY.md)。

---

## 目錄

- [已驗證的結果](#已驗證的結果)
- [架構](#架構)
- [快速開始](#快速開始)
- [設定](#設定)
- [客戶端接入](#客戶端接入)
- [Egress pool 與 IP 隔離](#egress-pool-與-ip-隔離)
- [避免被 flag](#避免被-flag)
- [API 表面](#api-表面)
- [運維](#運維)
- [專案結構](#專案結構)
- [測試](#測試)
- [限制與風險](#限制與風險)

---

## 已驗證的結果

在本機以真實上游驗證過：

- OpenAI Responses 非串流：`input: "Reply with exactly: pong"` → `output_text: "pong"`。
- OpenAI Responses 串流：`response.created` → `response.output_text.delta` → `response.completed`。
- OpenAI Responses reasoning：`reasoning.effort` 回傳 reasoning item + message；function tool 實際回傳 `function_call`（`get_weather` → `{"city":"Taipei"}`）。
- Anthropic Messages 非串流與串流：`pong`，`message_start` / `text_delta` / `message_stop`；thinking 會回傳 thinking block（signature 為 gateway 合成）。
- 官方 `openai` 與 `@anthropic-ai/sdk` 客戶端直接指向 gateway，四個路徑（Responses / Messages × 串流 / 非串流）全部通過。
- 模擬上游測試與單元測試：fingerprint gate、工具呼叫、平行工具、`previous_response_id`、background、429 quota、防毒化斷路器、串流截斷、SSE 邊界、pool 併發、`count_tokens` 與 scripts 輔助工具全數通過（執行 `bun test` 驗證）。

這代表 **fingerprint 與協議翻譯是可行的**；不變的是免費額度與上游政策會變。

---

## 架構

```text
OpenAI SDK / Codex / Cursor          Anthropic SDK / Claude Code
            │                                   │
            └──────────────┬────────────────────┘
                           ▼
                 ┌───────────────────┐
                 │  opencode-gateway │
                 │  /v1/responses    │
                 │  /v1/messages     │
                 └─────────┬─────────┘
                           │  Chat Completions + CLI fingerprint
                           ▼
                 ┌───────────────────┐
                 │   egress pool     │
                 │  session → route  │
                 │  quota per IP/day │
                 └─────────┬─────────┘
                           │ HTTP CONNECT
          ┌────────────────┼────────────────┐
          ▼                ▼                ▼
     residential IP   residential IP   residential IP
          │                │                │
          └────────────────┴────────────────┘
                           ▼
                 opencode.ai free tier
```

請求流程：

1. 解析 OpenAI / Anthropic 請求，轉成 Chat Completions messages、tools、tool_choice。
2. 依請求標頭（`x-gateway-platform`、`x-gateway-workdir`、`x-stainless-os`、`sec-ch-ua-platform`）動態對齊客戶端真實平台，產生無跨平台污染的 `<env>` 與對應的 `shell` 工具描述（客戶端已自帶 `<env>` 時原樣透傳；付費 key 可設 `INJECT_ENV_BLOCK=0`、`INJECT_CORE_TOOLS=0` 完全關閉）。
3. 以 `Authorization: Bearer public`、`opencode/latest/<version>/cli`、`x-opencode-*` 標頭送出；上游一律 `stream: true`。
4. egress pool 依 session affinity 選一個出口；同一個 session 不會中途換 IP。
5. 把上游 SSE 即時翻譯成 Responses / Anthropic 的 SSE 事件。
6. 以 exit IP + UTC 日期記帳；遇到 `FreeUsageLimitError` 就把該 IP 停到 `Retry-After` 指定的 UTC 重置時間。

---

## 快速開始

需求：**Bun 1.3+**（不要用 Node 跑，TLS/HTTP fingerprint 會不一樣）。

```bash
cd opencode-gateway
cp .env.example .env
# 編輯 .env：至少設定 DEFAULT_MODEL；要池化就設定 PROXIES 或 proxies.txt
bun install          # 安裝 runtime 依賴（socks）與 SDK 測試 devDependencies
bun run start
```

預設監聽 `http://127.0.0.1:8787`。

```bash
curl http://127.0.0.1:8787/health
curl http://127.0.0.1:8787/v1/models
```

第一次啟動可以只留 direct（本機 IP）測試：

```dotenv
EGRESS_MODE=direct
ALLOW_DIRECT=1
PROBE_INTERVAL_MS=0
```

要正式池化：

```dotenv
EGRESS_MODE=proxy_only
ALLOW_DIRECT=0
ISOLATION_MODE=strict
PROXIES=tw-01|http://user:pass@203.0.113.10:8080|TW,jp-01|http://user:pass@198.51.100.20:8080|JP
```

或使用 `proxies.txt`：

```text
tw-01|http://user:pass@203.0.113.10:8080|TW
jp-01|http://user:pass@198.51.100.20:8080|JP
```

若 provider 只提供 SOCKS5，Bun 不支援 `socks5://`，可用內建 bridge 為每個上游開一個 loopback HTTP CONNECT port：

```bash
bun run socks-bridge --file proxies-socks5.txt --base-port 19001
```

第一行對應 `http://127.0.0.1:19001`，第二行對應 `19002`，依此類推。把這些 localhost URL 填進 `proxies.txt` 即可。

若有 IPVanish 帳號，也可用內建 WireGuard + userspace `wireproxy` 自動佈建多國低負載節點（無需 `/dev/net/tun`）：

```bash
IPVANISH_USER=you@example.com IPVANISH_PASS=secret \
  bun run ipvanish-wg provision --count 6 --out-dir wg-nodes --proxies proxies.txt
bun run ipvanish-wg serve --dir wg-nodes --bin bin/wireproxy
```

驗證出口：

```bash
bun run verify-proxies
```

### Docker

```bash
mkdir -p config
cp proxies.example.txt config/proxies.txt
cp .env.example config/.env
# 在 config/.env 設定 API_KEYS（Docker 會綁 0.0.0.0，不能留空）與 ADMIN_TOKEN
# 若收緊 config 權限，請確保容器內的 uid 1000（bun）可讀（例如 chgrp 1000 config/* && chmod 640 config/*）
docker compose up -d --build
```

Docker 容器以 non-root（uid 1000 `bun`）執行，`/data` 預設使用具名 volume `gateway_data`（自動繼承 `bun:bun` 權限），`/config` 唯讀掛載供啟動載入與 `/admin/reload` 熱重載（單一來源 `./config/.env`，不需另複製 `./.env`）。若改用 host bind mount `./data:/data`，請先執行 `mkdir -p data && chown 1000:1000 data`。`HOST=0.0.0.0` 時如果 `API_KEYS` 為空，`/v1/*` 會全部回 401（避免變成公開 relay）。

---

## 設定

完整範例見 `.env.example`。最常改的：

| 變數 | 預設 | 說明 |
|---|---|---|
| `HOST` / `PORT` | `127.0.0.1` / `8787` | 建議只綁 loopback；要對外請加 API key 與 TLS。 |
| `API_KEYS` | 空 | 逗號分隔。空 + `ALLOW_NO_AUTH=1` 表示本機不驗證。 |
| `ADMIN_TOKEN` | 空 | 設定後才能用 `/admin/*`。 |
| `UPSTREAM_BASE_URL` | `https://opencode.ai/inference/openai/v1` | 上游 OpenAI-compatible base。 |
| `UPSTREAM_API_KEY` | `public` | 免費層用 `public`；有 Console key 可填真 key，脫離 IP quota。 |
| `OPENCODE_VERSION` | `2.4.3` | 影響 `User-Agent`；上游 gate 會看。 |
| `DEFAULT_MODEL` | `deepseek-v4.1-flash-free` | 未知/別名模型的最終落點。 |
| `MODEL_MAP` | `{}` | JSON 別名表，例如 `{"claude-sonnet-4-5":"glm-5.3-flash-free"}`。 |
| `MODEL_FALLBACK` | `1` | 客戶端送 `claude-*` / `gpt-*` 時是否自動映射到免費模型。 |
| `PROXIES` / `PROXY_FILE` | 空 / `./proxies.txt` | 出口池。格式 `label|url|country|tier`（`country`、`tier` 選填）。 |
| `EGRESS_MODE` | `auto` | `auto`、`proxy_only`、`direct`。 |
| `ISOLATION_MODE` | `balanced` | `strict` = 每個出口同時 1 session / 1 併發。 |
| `MAX_SESSIONS_PER_ROUTE` | `8` | balanced 模式下的 session 上限。 |
| `MAX_CONCURRENT_PER_ROUTE` | `2` | 每個出口的同時請求數。 |
| `ROUTE_RPM` | `10` | 每個出口每分鐘請求上限。 |
| `MIN_REQUEST_GAP_MS` | `150` | 同出口請求最小間隔（含 jitter 效果）。 |
| `QUOTA_FAILOVER` | `1` | 出口遇 `429` 或限流時自動切換至下一個最低延遲可用出口。 |
| `LOCK_COUNTRY` | `1` | session 優先留在同國出口；該國沒有健康節點時才跨國 failover。 |
| `PROBE_INTERVAL_MS` | `300000` | 出口健康檢查間隔；`0` = 關閉。 |
| `PROBE_FAILURE_THRESHOLD` | `2` | 連續幾次 probe 失敗才把出口標為 unhealthy；單次失敗不移除。 |
| `DB_PATH` | `./data/gateway.db` | SQLite；保存 session affinity、response、quota。 |

---

## 客戶端接入

### OpenAI SDK（Responses）

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="local")
resp = client.responses.create(
    model="deepseek-v4.1-flash-free",
    input="Write a haiku about proxies.",
)
print(resp.output_text)
```

串流：

```python
stream = client.responses.create(
    model="deepseek-v4.1-flash-free",
    input="Count to 5.",
    stream=True,
)
for event in stream:
    if event.type == "response.output_text.delta":
        print(event.delta, end="")
```

### Anthropic SDK（Messages）

注意：Anthropic SDK 的 `base_url` **不要**加 `/v1`，SDK 會自己接 `/v1/messages`。

```python
from anthropic import Anthropic

client = Anthropic(base_url="http://127.0.0.1:8787", api_key="local")
msg = client.messages.create(
    model="claude-sonnet-4-5",          # 會映射到 DEFAULT_MODEL
    max_tokens=512,
    messages=[{"role": "user", "content": "Write a haiku about proxies."}],
)
print(msg.content[0].text)
```

### Claude Code

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787
export ANTHROPIC_AUTH_TOKEN=local
export ANTHROPIC_MODEL=claude-sonnet-4-5
claude
```

### Codex

`~/.codex/config.toml`：

```toml
model_provider = "opencode-gateway"
model = "gpt-5.5"

[model_providers.opencode-gateway]
name = "OpenCode Gateway"
base_url = "http://127.0.0.1:8787/v1"
env_key = "GATEWAY_API_KEY"
wire_api = "responses"
```

```bash
export GATEWAY_API_KEY=local
codex
```

---

## Egress pool 與 IP 隔離

OpenCode 免費層的計數器是 **exit IP + UTC 日期**（IPv6 取 `/64`），不是 per account。Gateway 因此把「IP」當成一級資源：

- **一個 session 綁一個 route**：`affinity` 表保存 `session → route`，重啟後仍在；除非出口故障，不在會話中途換 IP。
- **同 IP 去重**：兩個 proxy 若實際出口相同，quota 共用；`verify-proxies` 會警告。
- **Quota ledger**：每個 `egressKey`（v4 或 v6 `/64`）記錄當日請求數、token、`blockedUntil`；不設本地硬性日上限，讓每個出口跑到上游真正回 `429` 為止。
- **429 停用與切換**：收到 `FreeUsageLimitError` 後依 `Retry-After` 停到 UTC 重置並自動切換至下一個最低延遲出口；全部出口都冷卻/封鎖時才回 429。
- **隔離模式**：`strict` 下一個出口同時只服務一個 session、一個併發；`balanced` 放寬到 8/2，適合有多個乾淨 IP。
- **國家鎖定**：session 優先留在同國出口（`LOCK_COUNTRY=1`）；若該國唯一節點被判定 unhealthy，會清除 affinity、改選其他國家的健康節點，避免整個會話卡在 503。
- **健康檢查**：透過 proxy 打 Cloudflare trace 取得真實 IP/國家/延遲，再打 upstream models 確認可達。連續 `PROBE_FAILURE_THRESHOLD` 次失敗才隔離；probe 進行中有真實請求成功，則丟棄該次過期結果。

設計細節、容量估算與 proxy 選擇見 [docs/PROXY-POOL.md](docs/PROXY-POOL.md)。錯誤分類與 2026-12-11 日誌判讀見 [docs/ERROR-TRIAGE.md](docs/ERROR-TRIAGE.md)。

---

## 避免被 flag

先釐清：你說的「被 flash」如果是指 **被 flag / 被風控**，重點不是一直換 IP，而是「看起來像一個正常的 OpenCode 客戶端，且每個 IP 的使用量像正常使用者」。

Gateway 已內建：

- 重現 OpenCode CLI 2.4.3 的標頭、session ID 格式、project hash、`stream: true`，並依請求標頭動態對齊 `<env>` 與 core tools 的平台（Windows / macOS / Linux / 中性預設），避免寫死單一 OS 污染上下文。
- 用 Bun 發請求（TLS/HTTP 指紋與 OpenCode 的 Bun runtime 一致；Node/curl 容易不同）。
- session 黏 IP、同國、序列化；不因單次 429 就把會話跳去別的國家。
- RPM / 併發 / 最小間隔；新 IP 不會被瞬間打滿，不設本地硬性每日上限（以上游實際 429 為準）。
- 429 立即停用該 IP，不 hammer、不重試。
- 失敗的出口隔離；403 fingerprint 錯誤不會誤殺整個池。

完整清單與事故處理見 [docs/ANTI-FLAG.md](docs/ANTI-FLAG.md)。

**沒有「保證不被 flag」的方法。** 免費層的限額是動態的，上游也會調 gate。要穩定生產請用 Console key 或 OpenCode Go；這個專案是協議研究與自架 gateway。

---

## API 表面

| Method | Path | 說明 |
|---|---|---|
| `POST` | `/v1/responses` | OpenAI Responses；支援 `stream`、`background`、tools、`previous_response_id`。 |
| `GET` | `/v1/responses/:id` | 取回 response。 |
| `DELETE` | `/v1/responses/:id` | 刪除。 |
| `POST` | `/v1/responses/:id/cancel` | 取消背景 response。 |
| `GET` | `/v1/responses/:id/input_items` | 取回 input items。 |
| `POST` | `/v1/responses/input_tokens` | 估算 input tokens。 |
| `POST` | `/v1/messages` | Anthropic Messages；支援 `stream`、tools、thinking。 |
| `POST` | `/v1/messages/count_tokens` | 估算 input tokens。 |
| `GET` | `/v1/models` | 依 `anthropic-version` 回傳 OpenAI 或 Anthropic 格式。 |
| `GET` | `/v1/models/:id` | 單一模型。 |
| `GET` | `/health` / `/ready` | 存活/就緒。 |
| `GET` | `/metrics` | 簡單 Prometheus 文字。 |
| `GET` | `/admin` / `/console` | 網頁管理台（在頁面輸入 `ADMIN_TOKEN` 登入）。 |
| `GET` | `/admin/state` | 需要 `ADMIN_TOKEN`；池、quota、usage、模型。 |
| `GET` | `/admin/logs` | 需要 `ADMIN_TOKEN`；最近請求紀錄。 |
| `POST` | `/admin/reload` | 從磁碟熱重載 `.env`（或 `ENV_FILE`）可調參數與 `proxies.txt`，並刷新模型。 |
| `POST` | `/admin/probe` | 立即檢查所有出口。 |

相容性與每個欄位的處理方式見 [docs/COMPAT.md](docs/COMPAT.md)。

---

## 運維

```bash
# 看池與 quota
curl -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:8787/admin/state

# 熱重載 .env 與 proxies.txt
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:8787/admin/reload

# 立即探測
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:8787/admin/probe
```

`/admin/state` 的 `requestsToday` 與 `blockedUntil` 是 gateway 自己追蹤的記帳；若同一個 IP 也被你本機的 OpenCode 使用，上游可能會更早回 `429`。這種情況下請把 gateway 與日常 OpenCode 分開 IP，或直接用 Console key。

---

## 專案結構

```text
src/
  app.ts                 HTTP 路由、auth、CORS、admin
  index.ts               Bun.serve 入口與 graceful shutdown
  context.ts             AppContext 與 requestId
  config.ts              .env 解析、熱重載與設定載入
  identity.ts            CLI 標頭 fingerprint、逐請求多平台 <env> 與 core tools
  models.ts              免費模型目錄與別名
  store.ts               SQLite：session/response/affinity/quota
  admin-ui.ts            /admin / /console 網頁管理台
  pool/
    pool.ts              egress 選擇、quota、隔離、failover
    probe.ts             出口 IP/國家/上游可達性
    strategy.ts          延遲評分、EWMA 與等待分類
  upstream/
    runner.ts            fetch + retry + 429/防毒化處理
    stream.ts            Chat Completions SSE → 中立事件
    types.ts             中立串流/用量型別
  translate/
    common.ts            session key、token 估算、裁切、usage 轉換
    responses.ts         Responses 匯出入口
    responses-input.ts   Responses 請求解析與上下文載入
    responses-stream.ts  Responses 物件與 SSE 串流建構
    anthropic.ts         Messages 匯出入口
    anthropic-input.ts   Messages 請求解析與驗證
    anthropic-stream.ts  Messages 物件與 SSE 串流建構
    upstream.ts          Chat Completions body 組裝
  routes/
    responses.ts         /v1/responses* 路由
    messages.ts          /v1/messages* 路由
    admin.ts             /admin/* 與 /metrics 路由
    shared.ts            API key 擷取、session 與回傳標頭
  util/                  ids、SSE、錯誤、log、文字與 IP 正規化
test/                    mock upstream 與單元/整合測試
scripts/                 probe-upstream、verify-proxies、socks5-bridge、ipvanish-wg、sdk-smoke
docs/                    feasibility、proxy pool、anti-flag、compat、error triage、capture
```

---

## 測試

```bash
bun test
bunx tsc --noEmit
```

`bun test` 使用本機 mock upstream，不會消耗真實 quota；它會驗證：

- CLI fingerprint gate（UA、session、project、逐請求多平台 `<env>`/core tools、`stream`）與假性午夜 gate-429 保護。
- Responses 非串流/串流、`previous_response_id`、function call、background。
- Anthropic 非串流/串流、tool use、count_tokens。
- 429 `FreeUsageLimitError` → 429 + `Retry-After` + 停用出口。

真實上游 smoke（會消耗少量 quota）：

```bash
GATEWAY_URL=http://127.0.0.1:8787 bun run sdk-smoke
```

---

## 限制與風險

- **不是所有功能都能完整支援**：Responses 的內建工具（web search/file search/code interpreter/computer/image generation/MCP）、音訊、PDF/二進位檔案（純文字與支援格式的 `data:image/*` 可內嵌；圖片需模型目錄具 vision 能力）、prompt caching、encrypted reasoning；Anthropic 的 server tools、MCP、container、context management、batches、原生 thinking signature、prompt caching 都無法由 Chat Completions 上游提供。詳見 [docs/FEASIBILITY.md](docs/FEASIBILITY.md)。
- **免費層會變**：模型清單、每日上限、gate 規則、`Retry-After` 都可能改。`OPENCODE_VERSION` 要跟上。
- **TLS 指紋**：請用 Bun；用 Node 或 curl 直接打上游可能得到 403/429。Gateway 本身用 Bun。
- **Proxy 品質決定成敗**：公開/datacenter proxy 通常已被大量使用；請用專用 residential/mobile，且每個出口有獨立 IPv4 或 IPv6 `/64`。
- **合規**：免費層屬於 OpenCode；請自行確認上游條款與你所在區域的法律。這個專案不附帶任何帳號、proxy 或額度。

---

MIT License.




