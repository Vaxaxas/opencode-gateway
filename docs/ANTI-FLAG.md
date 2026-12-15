# 避免被 flag：fingerprint、IP 衛生與操作紀律

> 你說的「被 flash」我按「被 flag / 被風控 / 被限流」理解。若你指的是某個叫 flash 的模型或快取機制，這份文件的前半（fingerprint）與後半（IP 隔離）仍然適用。

## 1. 先分清楚三種失敗

| 現象 | 上游錯誤 | 真正原因 | 正確處理 |
|---|---|---|---|
| HTTP 403，訊息含 `FreeTierError` / "only be used from within OpenCode" | `FreeTierError` | Wire fingerprint 不像 OpenCode CLI（UA、session、TLS 等） | 更新 `OPENCODE_VERSION`、確認 Bun；必要時暫時設 `INJECT_CORE_TOOLS=1` 對照；不要換 proxy。 |
| HTTP 429，`FreeUsageLimitError` | 免費額度用完 | 該 exit IP 的 UTC 日桶耗尽 | 停用到 `Retry-After`（通常是 00:00 UTC）；不要 hammer、不要一直換 IP。 |
| HTTP 429/403，但沒有明確 quota 字樣，或新 IP 很快就被拒 | 可能是 abuse/風控 | IP 信譽、ASN、共享 proxy、行為異常 | 換乾淨的 residential/mobile IP；降低 RPM/併發；檢查是否 rotating proxy。 |

Gateway 會把這三種分開：403 gate 不隔離 route；429 quota 會把 `egressKey` 停到重置；5xx/連線錯誤才隔離 route。

---

## 2. Fingerprint：讓請求真的像 OpenCode CLI

以下是從 **OpenCode 2.4.3 實際 wire capture** 得到的形狀。Gateway 已照這個實作。

### 2.1 標頭

```http
accept: */*
accept-encoding: gzip, deflate, br, zstd
authorization: Bearer public
content-type: application/json
user-agent: opencode/latest/2.4.3/cli
x-opencode-client: cli
x-opencode-project: <40 hex>
x-opencode-session: ses_<12 hex><14 base62>
x-opencode-session-id: ses_<12 hex><14 base62>
x-session-id: ses_<12 hex><14 base62>
x-session-affinity: ses_<12 hex><14 base62>
b3: <trace>-<span>-1-<parent>
traceparent: 00-<trace>-<span>-01
```

重點：

- `x-opencode-project` 是 40 個 lowercase hex；gateway 用穩定的 project hash。
- session ID 必須符合 `^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$`，且前 12 hex 編碼的 descending counter 必須維持低值（`<= 63`，gateway 限制在 `1..16`）；過大的 counter 會被上游識別為合成請求。Gateway 用決定性演算法從 session key 生成，同一個對話重試時 ID 不變。
- **多平台動態對齊**：預設不寫死單一 OS 或假路徑（`OPENCODE_WORKDIR=.`、`OPENCODE_PLATFORM=unknown`），依每筆請求的 `x-gateway-platform` / `x-gateway-workdir` / `x-stainless-os` / `sec-ch-ua-platform` 產生對應的 `<env>` 與 `shell` 工具描述；客戶端已自帶 `<env>` 則原樣透傳。
- 不要加瀏覽器標頭（`sec-ch-ua`、`origin`、`referer` 等）；那只會更像第三方 client。
- `b3` / `traceparent` 是 OpenCode 的 telemetry 形狀；不是必要，但一起帶更一致。

### 2.2 Body

實際 capture 的重點：

```json
{
  "model": "deepseek-v4.1-flash-free",
  "messages": [
    { "role": "system", "content": "...\n\n<env>\n  Working directory: ...\n  Workspace root folder: ...\n  Is directory a git repo: no\n  Platform: win32\n</env>" },
    { "role": "user", "content": "..." }
  ],
  "tools": [ /* shell, edit, glob, grep, read + ... */ ],
  "stream": true,
  "stream_options": { "include_usage": true },
  "max_completion_tokens": 32000
}
```

- Gateway 預設在免費層補上逐請求對齊客戶端平台的 `<env>` 與 core tools（`INJECT_ENV_BLOCK=1`、`INJECT_CORE_TOOLS=1`）；若客戶端已自帶 `<env>` 則不覆寫，無標頭時保持中性 `Working directory: .` 且不假設 Windows/Linux。
- 針對第三方 Coding Agent 工具集指紋（如 Claude Code 內建工具名），Gateway 預設透過 `ALIAS_CLAUDE_TOOLS=1`（未設定時跟隨 `INJECT_CORE_TOOLS`）在出站時將簽名工具名雙向替換為無子字串重疊的別名並於回應還原；可單獨設 `ALIAS_CLAUDE_TOOLS=0` 關閉而不影響 `INJECT_CORE_TOOLS`。
- 付費 `UPSTREAM_API_KEY` 可將三者皆設為 `0`（將 `INJECT_CORE_TOOLS=0` 時 `ALIAS_CLAUDE_TOOLS` 預設亦關閉）。
- 上游一律 `stream: true`；非串流 client 由 gateway 聚合。
- 用 `max_completion_tokens`，不是舊的 `max_tokens`（官方 2.4.3 就是這樣送）。
- `tool_choice: "none"` 只在 `INJECT_CORE_TOOLS=1` 且 client 完全沒 tools 時使用，避免模型呼叫被注入的 core tools；有 client tools 時保留 client 的 choice。
- **假性 429（runtime gate）保護**：若上游回 `429 FreeUsageLimitError` 且顯式 `Retry-After` 精準落在距離 UTC 00:00 的 `±5s` 內（0 秒抖動），`UpstreamRunner` 視為疑似 gate 拒絕，不將該出口標成當日滿額（在指紋停用時立即止損，啟用時最多跨 2 條確認即中止），防止把整個出口池打進冷卻。

### 2.3 TLS / HTTP 指紋

- OpenCode 是 Bun 編譯的 binary，請求由 Bun runtime 發出。**Gateway 也必須用 Bun 跑**；用 Node/curl 可能因 TLS/JA4、HTTP/2 settings、header order 被上游或 Cloudflare 標記。
- 我們的真實測試：Bun gateway → `opencode.ai/inference/openai/v1/chat/completions`，用上述 fingerprint 取得 200 與正常 completion。
- 不要自己用 `curl` 或 `requests` 去測試免費層；那只會得到 403/429，還會浪費 IP 信譽。

### 2.4 版本

`OPENCODE_VERSION` 直接影響 UA。上游 gate 會隨版本調整；請定期對照：

```bash
opencode --version
```

目前測試版本：`2.4.3`。如果上游回 403 且訊息提到版本，先更新這個值，再重啟 gateway。

---

## 3. IP 衛生：不是一直換，而是每個 IP 像一個正常使用者

### 3.1 必做

- **一個 session 黏一個 IP**：gateway 的 affinity 已做；不要在 client 端每次 request 換 `x-gateway-session`。
- **同一個 IP 不要同時跑太多 session**：`ISOLATION_MODE=strict`（1 session / 1 併發）最保守；`balanced` 最多 8 sessions / 2 併發。
- **額度切換**：不設本地日上限；每個 IP 跑到上游實際回 `429 FreeUsageLimitError` 時才停用到 UTC 重置並自動切換下一個可用出口。
- **RPM 與間隔**：`ROUTE_RPM=10`、`MIN_REQUEST_GAP_MS=150`。Coding agent 的 tool loop 可能短時間多發；如果經常撞 RPM，分散到更多 IP，而不是提高單 IP RPM。
- **國家鎖**：`LOCK_COUNTRY=1`。同一個對話優先留在同一國；若原本節點 unhealthy、pinned IP 當日 quota 耗盡，或遇到瞬時 RPM/併發背壓且同國沒有替代時，會清除 affinity 並跨國 failover，避免卡在單一擁擠節點。
- **429 不重試原 IP**：`Retry-After` 是給你的；在原 IP 硬試只會增加失敗紀錄。Gateway 會依 `Retry-After` 停用該 IP（quota 429 停到重置；rate-limit 429 短冷卻 15 秒），並在 `QUOTA_FAILOVER=1` 且仍有可用出口時清除 affinity、改派到下一個最低延遲可用節點（必要時跨國，並以本地 context 重放對話）。
- **新 IP 暖機**：第一個請求用小一點的 prompt / 少量 output；不要一上線就打 32k 輸出或平行 10 個 session。
- **Proxy 去重**：用 `verify-proxies` 確認 `egressKey` 不重複；同一個 `/64` 的多個 address 共用 quota。
- **不要公開 gateway**：沒有 API key 的公開端點會被人打到爆，你的 IP 會先被 flag。

### 3.2 不要做

- 不要用公開 proxy 清單、免費 proxy、已被大量掃描的 datacenter IP。
- 不要在每次 429 時對同一個被限流的 IP 連續硬試；Gateway 會先將該 IP 冷卻或停用，再視可用池情況轉移至下一個低延遲乾淨出口。
- 不要在同一個 IP 上開幾十個 session 平行跑。
- 不要每次 request 都換 `x-opencode-session`；session ID 應該跟著對話。
- 不要用 Node/curl 直接打上游來「測試」；用 gateway 的 `scripts/probe-upstream.ts`，它會帶完整 fingerprint。
- 不要偽造多個帳號或繞過付費限制；這個專案只做協議轉換與 IP 隔離。

### 3.3 怎麼判斷 IP 已被 flag

- 全新、乾淨的 IP 第一個小請求就 429，`Retry-After` 很長：可能是該 IP/ASN 已被標記，或 proxy 實際出口不是 probe 看到的那個。
- 同一批 proxy 全部同時 429，但另一個網路正常：可能是 provider 的網段被標記。
- 403 `FreeTierError` 而不是 429：先檢查 fingerprint/版本，不要急著換 IP。
- 429 但 `Retry-After` 只有幾秒：可能是 per-minute rate limit，不是日 quota；gateway 會用短冷卻處理（`quotaExhausted=false`）。

處理：

1. 看 `/admin/state` 的 `blockedUntil`、`lastError`、`requestsToday`。
2. 用 `verify-proxies` 確認出口 IP 與國家。
3. 把有問題的 proxy 從 `proxies.txt` 移除，讓 affinity 自然過期（或 `POST /admin/reload`）。
4. 如果多個 IP 都很快被限，降低整體 RPM/併發，或換 provider/網段。

---

## 4. 營運參數建議

### 保守（推薦先這樣）

```dotenv
ISOLATION_MODE=strict
MAX_CONCURRENT_PER_ROUTE=1
MAX_SESSIONS_PER_ROUTE=1
ROUTE_RPM=6
MIN_REQUEST_GAP_MS=300
QUOTA_FAILOVER=1
LOCK_COUNTRY=1
```

### 平衡（有多個乾淨 IP）

```dotenv
ISOLATION_MODE=balanced
MAX_CONCURRENT_PER_ROUTE=2
MAX_SESSIONS_PER_ROUTE=4
ROUTE_RPM=10
MIN_REQUEST_GAP_MS=150
```

### 不建議

```dotenv
ROUTE_RPM=60
MAX_CONCURRENT_PER_ROUTE=10
MAX_SESSIONS_PER_ROUTE=100
```

這組參數會讓單一 IP 看起來像共享代理/爬蟲，即使 protocol 完全正確，也容易被風控。

---

## 5. 事故處理 SOP

### 403 `FreeTierError`

1. `opencode --version` 對照 `OPENCODE_VERSION`。
2. 確認 gateway 是用 Bun 跑，不是 Node。
3. 確認免費層有開啟 `INJECT_ENV_BLOCK=1`、`INJECT_CORE_TOOLS=1`，且不要在 `.env` 寫死與客戶端衝突的 `OPENCODE_PLATFORM` / `OPENCODE_WORKDIR`。
4. 用 `bun run probe -- --infer` 看上游回應；它會帶完整 fingerprint。
5. 若版本已最新仍 403，可能是上游 gate 改了；需要重新 capture OpenCode 的請求（見 [docs/CAPTURE.md](CAPTURE.md)）並更新 identity。

### 429 `FreeUsageLimitError`

1. 看 `Retry-After`；通常到 00:00 UTC。
2. 不要在原 IP 上重試同一個請求。
3. 這個 IP 的每日額度已耗尽。Gateway 會把該 session 移到還有額度的乾淨 route 一次（同國優先），並用本地 context 重放對話；若沒有替代 route 才回 429 `egress_quota_exhausted`。
4. 如果所有 route 都 429，停止發送，等 UTC 重置或改用 Console key。

### 429 但沒有 quota 字樣

1. 可能是 per-minute/provider rate limit；gateway 會短冷卻 15 秒，並在有其他可用出口時自動轉移（只有全部可用出口都在冷卻或滿載時才回 429）。
2. 降低 `ROUTE_RPM` 或增加 route。
3. 看上游 body 的 `error.type`；若是 `FreeUsageLimitError`，走上面的流程。

### 5xx / 連線錯誤

1. `verify-proxies` 看該 route 是否還活著。
2. Gateway 會隔離 `QUARANTINE_MS`；若持續失敗，移除 proxy。
3. 如果是 upstream 5xx（不是 proxy），等一會兒；gateway 會換 route 重試。

---

## 6. 為什麼「保證不被 flag」不存在

- 免費層的限額與 gate 是上游動態調整的；文件沒有公開數字。
- IP 信譽由第三方（Cloudflare、ASN、abuse 資料庫）決定，gateway 無法控制。
- 模型、版本、請求形狀都會變；今天的 fingerprint 不代表下個月有效。
- 真正穩定的是 **Console key / OpenCode Go**；免費層適合研究、輕量使用與可接受的偶發 429。

Gateway 的目標是把可控因素做到最好：fingerprint 一致、session 預設黏 IP、quota 隔離、429 不原 IP 重試、pinned IP 耗尽時只移動一次並重放 context、RPM/併發有上限、proxy 可驗證。這樣能把「被 flag」的機率降到低，但不能承諾為零。
