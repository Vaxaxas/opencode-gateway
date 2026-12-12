# Egress pool 與 IP 隔離

## 1. 為什麼要池化

OpenCode 免費層的 anonymous 額度是 **per exit IP** 記帳，不是 per account、per API key 或 per session。對 gateway 來說，一個出口 IP 就是一個「每日額度桶」：

- Key 形狀：`ip::<ip>`；IPv6 取前 4 個 hextet（`/64`），所以同一個 `/64` 內換 address 不會換桶。
- 視窗：UTC 日曆日；`Retry-After` 通常就是距離下一個 `00:00 UTC` 的秒數。
- 429 類型：`FreeUsageLimitError`（免費額度用完）或 `GoUsageLimitError`（Go 額度）；兩者都不該重試。
- 200 才計數：上游在 provider 回應成功後 `track()`；429 在 provider 呼叫前就丟出，所以 429 不消耗 token，但會把該 IP 標記為耗尽。
- 新 IP 可能有一段「lifetime count < 7 × daily limit」的加倍期；這是上游動態行為，**不要依賴**。本 gateway 不設本地日上限，完全由上游 `429 FreeUsageLimitError` 判定何時耗盡。
- 數字不是公開合約：社群量測從 ~168 到 ~939 都有；文件只說每日上限、動態調整。每個出口會跑到上游實際回 `429` 後再停放並切換下一條出口。

因此：

- 多個 proxy 若出口 IP 相同，quota 共用，不能用來「增加額度」。
- 同一個 session 若中途換 IP，等於把同一個對話拆到兩個桶，且行為不像正常 client；不建議。
- 真正有效的池化是「多個乾淨、獨立、穩定的出口」，而不是「同一個出口一直換」。

---

## 2. Gateway 的池設計

### 2.1 Route

每個 route 代表一個出口：

```ts
{
  id, url, label, tier,
  egressIp, egressKey, country,
  health, latencyMs, ewmaLatencyMs, cooldownUntil, quotaUntil,
  active, sessions, rpm[]
}
```

- `direct` 是 host 自己的 IP，永遠存在（除非 `EGRESS_MODE=proxy_only`）。
- 每個 proxy 一個 route；URL 支援 `http://user:pass@host:port` 與 `https://...`。
- `tier` 可於設定檔第 4 欄指定（`1` = 主力專用節點如 WireGuard、`2+` = 備援節點如共享 SOCKS5），`tier = 1` 不加罰，`tier >= 2` 依 `(tier - 1) × 250` ms 計入評分懲罰。
- `egressKey` 由 probe 得到的真實 IP 正規化：IPv4 直接、IPv6 `/64`。
- 兩個 route 若 `egressKey` 相同，視為同一個 quota 桶；`verify-proxies` 會警告。

### 2.2 Probe

`src/pool/probe.ts`：

1. 透過 route 打 `https://cloudflare.com/cdn-cgi/trace`，取得 `ip=`、`loc=`、延遲。
2. 失敗時 fallback 到 `https://api.ipify.org?format=json`。
3. 再打 upstream models endpoint（不消耗 inference quota），確認 OpenCode 可達。
4. 寫入 `route_state` 表；重啟後可先沿用上次的 egress 資訊。

建議間隔 5 分鐘；`PROBE_INTERVAL_MS=0` 可關閉（測試/本機 direct 模式）。

單次 probe 失敗**不會**立刻隔離出口：要連續 `PROBE_FAILURE_THRESHOLD`（預設 2）次失敗才標記 unhealthy。若 probe 執行期間有真實請求成功，該次 probe 結果視為過期並丟棄，避免慢 probe 把正在服務的節點誤殺。每支 probe 另有硬性 deadline（`PROBE_TIMEOUT_MS × 3 + 2s`），防止 Bun proxy fetch 卡住整個巡檢。

### 2.3 選擇

`EgressPool.acquire()` 與 `src/pool/strategy.ts`：

1. **Affinity 黏著＋滿池備援**：從記憶體與 SQLite 讀 `session_key → route_id`。若 route 可用、quota 未耗盡且健康，直接使用；若遇短暫 `concurrency` 會先短等（最多 300ms），但只要該 route 撞到 `RPM`、持續忙碌、配額耗盡或進入冷卻／不健康，且池中仍有其他未冷卻出口，**會立刻清理 affinity 並改派到下一個最低延遲的可用出口（包括跨國備援）**。只有全部出口都已冷卻、限流或額度耗盡時才回 `429`。
2. **延遲優先評分 + 窄頻帶選路**：對候選 route 以 `scoreRoute()` 計算（單位為毫秒等效分數）：
   `min(ewmaLatencyMs ?? 1500, 15000) + active×400 + (rpm/routeRpm)×300 + sessions×40 + sameIpSessions×20 + min(250, requestsToday) + max(0, tier - 1)×250 + reliability + evictionPenalty`
   （`evictionPenalty` 在需要淘汰閒置 session 時為 `1200 - min(300, oldestIdleMs / 300000)`，否則為 `0`）。
   延遲採用 EWMA（`alpha=0.3`，含 probe 與上游 TTFB）平滑抖動並作為第一優先排序；只在最佳分數 `+100` ms 內的窄頻帶（最多前 2 名）隨機破平手，確保低延遲出口優先承接流量。
3. **硬性條件與快速失敗**：quota、冷卻、健康、`active < MAX_CONCURRENT_PER_ROUTE`、`sessions < MAX_SESSIONS_PER_ROUTE`（僅檢查新 session）、同 IP session 上限、RPM。若只剩 `quota`、`unhealthy`、`sessions` 或長 RPM 等終端阻擋，立即失敗回報，不再空轉等待 2.5 秒。
4. **Balanced 模式閒置 LRU 回收**：當 `ISOLATION_MODE=balanced` 且候選都滿 `MAX_SESSIONS_PER_ROUTE` 但仍有配額時，自動淘汰閒置超過 `SESSION_IDLE_EVICT_MS`（預設 120 秒、且無進行中請求）的最久未用 session affinity（`strict` 模式永遠不淘汰），避免舊 session 佔滿名額導致新對話鎖死；配額歸零或被 429 封鎖時也會主動清光該出口上的舊 affinity。
5. **半開恢復（Half-open recovery）**：因連線／5xx 被執行期隔離（非連續 probe 失敗）的 route，在 `QUARANTINE_MS` 期滿後允許 1 筆 canary 請求試探，成功即恢復 `healthy`，不需苦等下一次 5 分鐘巡檢。
6. **國家鎖（軟鎖）**：session 優先選同國出口（`LOCK_COUNTRY=1`）。若該國全部節點都在 unhealthy/cooldown、RPM/併發滿載，或 pinned IP 的每日 quota 已耗盡，且其他國家仍有健康可用節點時，會清除 affinity、同國優先找替代，沒有才跨國；只有所有可用節點都在冷卻、滿載或耗盡時才回 429。
7. **最小間隔**：同 route 的請求至少間隔 `MIN_REQUEST_GAP_MS`，避免瞬間 burst。
8. **Direct fallback**：`auto` + `ALLOW_DIRECT=1` 時，只有在 proxy 全部因 quota／健康問題不可用時才用 host IP；單純 concurrency／RPM 滿載會回 429，避免用 host IP 吃流量。

### 2.4 Quota ledger

`quotas` 表：

```sql
(egress_key, day) PRIMARY KEY,
requests, tokens_in, tokens_out, blocked_until
```

- 每次上游 200 且串流有效：`requests += 1`（不管 client 是否中斷；上游已計數）。
- 200 但 body 不是 SSE（例如代理登入頁）不計；200 但串流截斷會計入（上游可能已計），同時隔離該 route。
- 收到 429 `FreeUsageLimitError`：`blocked_until = now + Retry-After`（不設本地硬性每日請求上限）。
- `Retry-After` 解析成 duration，再存 absolute timestamp；重啟後仍有效。
- 若 429 發生在第一次 probe 成功之前，會先記在 `route:<id>`；probe 取得真實 IP 後會把該 bucket 合併到 `v4:`／`v6:` key，避免 block 遺失。

### 2.5 Failover

| 失敗 | 行為 |
|---|---|
| 連線錯誤 / 5xx（尚未送 header） | 標記 route failure、短冷卻、換下一個 route，最多 `MAX_ATTEMPTS`。 |
| Route 被 probe 判 unhealthy | 清除該 session 的 affinity，先找同國其他節點，沒有就跨國 failover；不再因單一 pinned route 直接回 503。 |
| 429（新 session） | 停用該 IP 到重置；若有其他可用 route，換一次；沒有就回 429。若同一個請求連續打到 2 個「當日已有成功流量」的出口都回 `FreeUsageLimitError`，啟動防毒化斷路器：判定為請求指紋／gate 問題而非真正 IP 耗盡，將兩者退回短冷卻 `QUARANTINE_MS` 並立刻中止 failover，避免整池被誤鎖到 UTC 午夜。 |
| 429（已綁定 session，IP 當日 quota 耗尽） | 清除 affinity，保留本地對話 context，換到還有額度的 route（同國優先，沒有才跨國）；回傳 `egress_quota_exhausted` 只會在全部 route 都沒額度時發生。 |
| 429（已綁定 session，RPM/併發背壓） | 若池中還有其他未冷卻／可用的低延遲出口，立即轉移至下一個最低延遲出口（必要時跨國）；只有全部出口都在冷卻或滿載時才回 429 並帶 `Retry-After`。 |
| 403 `FreeTierError` | 不是 route 問題，是 fingerprint/gate；不隔離 route，回 403 並提示更新版本。 |
| 400/404/422 | 上游拒絕參數；不換 route，直接把錯誤回給 client。 |
| Client 斷線 | 不懲罰 route；lease 以 499 釋放。 |
| Stream 中途錯誤 | 已送 header，不能換 route；送錯誤事件並結束。 |

### 2.6 隔離模式

```dotenv
ISOLATION_MODE=strict
```

| 模式 | sessions / route | concurrent / route | 適用 |
|---|---:|---:|---|
| `strict` | 1 | 1 | 最保守；每個 IP 一次只服務一個對話。 |
| `balanced` | 8 | 2 | 多個乾淨 IP、想要吞吐；仍保持 session 黏 IP。 |

`strict` 會把 `MAX_SESSIONS_PER_ROUTE` 與 `MAX_CONCURRENT_PER_ROUTE` 強制為 1，不管 env 寫多少。這是刻意的：一個 IP 同時多個 session 最容易看起來像共享/代理流量。

注意 session 上限是以 affinity 計，閒置 session 仍會佔用名額直到 `SESSION_TTL_MS`（預設 12 小時）。若你的工作流程會不斷開新對話，請增加 proxy 數量或縮短 TTL；不要把 strict 當成「同一 IP 可輪流服務多個對話」。

### 2.7 為什麼不「每個 request 輪換 IP」

- 同一個對話會從多個 IP 出現，和正常 client 行為不符。
- 每個 IP 只看到片段，RPM/併發更難預測，反而更容易觸發風控。
- Prompt cache / session 連續性沒有意義（雖然免費層 cache 本來就有限）。
- 429 時輪換 IP 會被視為規避；新 IP 也可能立刻被標記。

正確做法：**session 預設黏 IP；只有在 pinned IP 的當日 quota 耗盡、tunnel 被隔離，或遇到 RPM/併發背壓且池中仍有其他可用節點時才轉移並由本地 response store 重放完整對話 context，而不是無條件 per-request 輪換 IP。**

---

## 3. Proxy 需求

### 3.1 協定

- 必須支援 **HTTP CONNECT**：`http://` 或 `https://` proxy URL。
- Bun 的 `fetch({ proxy })` 目前原生支援 HTTP/HTTPS proxy，**不支援 SOCKS5**（Bun 的 SOCKS PR 尚未合併）。
- 若你的 provider 只給 SOCKS5，請在前面放一個 local HTTP CONNECT bridge（例如 gost/3proxy），再把 `http://127.0.0.1:PORT` 填進 gateway。本專案內建 `scripts/socks5-bridge.ts`，會為每個 SOCKS5 上游開一個 loopback HTTP CONNECT port：
  ```bash
  bun run socks-bridge --file proxies-socks5.txt --base-port 19001
  ```
  假設第一行是 `socks5://user:pass@mel.socks.example.com:1080`，就在 `proxies.txt` 加 `ipvanish-mel|http://127.0.0.1:19001|AU`。
  - 實測 IPVanish 共享 SOCKS5 出口時，容易有部分節點先被其他 VPN 使用者耗盡當日免費額度（2026-12-11 實測 17 條中當下 3 條回 `200`、14 條為 `429 FreeUsageLimitError` 待 UTC 重置），且部分節點延遲較高或偶發 `ECONNRESET`（如 `lin` ~11s、`mia` ~20s）。建議以 WireGuard 為主力、SOCKS5 作為補充或 fallback：gateway 的評分公式會因延遲自然優先選擇 WireGuard，已撞 429 的 SOCKS5 也會自動跳過直到 `blocked_until` 過期。
  - 若正式環境同時啟用 WireGuard 與 SOCKS5 補充路由，重啟順序為：`wireproxy` → `socks5-bridge.ts` → `gateway` → `cloudflared`。
- 若要在無 TUN 裝置的容器使用 WireGuard 多節點，可搭配 userspace `wireproxy`（每個節點一個 `[http]` listener），或使用內建 `scripts/ipvanish-wg.ts` 自動向 IPVanish v3 API 註冊多組獨立節點並產生 `proxies.txt`。

### 3.2 品質

- **專用 residential / mobile** 優先；datacenter ASN 很容易被上游或 Cloudflare 標記。
- 每個 route 最好有獨立的 IPv4，或獨立的 IPv6 `/64`；同一個 `/64` 的多個 address 共用 quota。
- 不要用公開 proxy 清單：那些 IP 通常已被大量使用者打到 429 或列入 abuse。
- 選低延遲、穩定連線；串流請求對中途斷線很敏感。
- 支援帳號密碼；gateway 會用 URL credentials 或 `Proxy-Authorization`。
- 注意 provider 的「sticky session」設定：如果每次連線都換 IP，session affinity 會失效。

### 3.3 格式

`PROXIES`（逗號或換行）：

```dotenv
PROXIES=tw-01|http://user:pass@203.0.113.10:8080|TW,jp-01|http://user:pass@198.51.100.20:8080|JP
```

`proxies.txt`（第 3 欄 `country` 與第 4 欄 `tier` 皆為選填）：

```text
# label|url|country|tier
tw-01|http://user:pass@203.0.113.10:8080|TW|1
jp-01|http://user:pass@198.51.100.20:8080|JP|2
```

- `country` 是 ISO-3166 alpha-2；probe 會用 Cloudflare `loc` 覆蓋。
- label 要唯一；重複 URL 會去重。
- 不要把 credential 提交到 git；`.env` 與 `proxies.txt` 已在 `.gitignore`。

### 3.4 驗證

```bash
bun run verify-proxies
```

輸出每個 proxy 的真實 IP、國家、延遲、upstream 可達性，並列出共用同一 `egressKey` 的 route。建議每次換 proxy 或每次部署前跑一次。

---

## 4. 容量規劃

以 `ROUTE_RPM=10`、`MAX_CONCURRENT_PER_ROUTE=2` 估算：

- 每個乾淨 IP 每日通常可承載約 160–200+ 次請求（依上游動態限額而定，撞到 `429` 後自動切換下一個出口）。
- 若你同時在本機跑 OpenCode，它也會吃同一個 IP 的桶；把 gateway 與日常 OpenCode 分開 IP，或直接用 Console key。

`/admin/state` 的 `requestsToday` 與 `blockedUntil` 是 gateway 自己的記帳；沒有本地上限，實際剩餘額度以上游是否回 `429` 為準。

---

## 5. 安全

- 預設只綁 `127.0.0.1`。對外部署請加 TLS reverse proxy 與 `API_KEYS`。
- `ADMIN_TOKEN` 必設；否則 `/admin/*` 全部 401。
- Proxy credential 只存在 `.env` / `proxies.txt`，`/admin/state` 會遮罩。
- Gateway 不記錄 prompt；只記錄 endpoint、model、route、status、latency、tokens。
- SQLite 存在 `DB_PATH`；內含 session affinity 與 response 內容（若 `store=true`）。請把 `data/` 權限設好。
- Docker 範例使用 non-root（uid 1000）、`cap_drop: ALL`、`no-new-privileges`、read-only root，`/data` 使用具名 volume（或 UID 1000 可寫 bind mount），`/config` 唯讀掛載。

---

## 6. 常見問題


**Q: 為什麼 429 後換 proxy 還是 429？**
A: 可能 (1) 新 proxy 的出口 IP 已被其他使用者用完；(2) proxy 是 rotating，實際出口和 probe 時不同；(3) 上游把整個 ASN/網段標記；(4) `Retry-After` 還沒到 UTC 重置。先看 `verify-proxies` 的 `egressKey` 與 `/admin/state` 的 `blockedUntil`。

**Q: 為什麼 session 被移到別的 IP？**
A: 五種情況：原本 route 連線失敗/被隔離/被移除、pinned IP 的每日 quota 耗盡、同國已無可用節點，或遇到 RPM/併發背壓且池中仍有其他可用低延遲節點（此時會轉移而非卡死）。quota 或故障移動會保留本地對話 context，`previous_response_id` 仍可解析。log 會留下 `pinned egress hit its daily quota; moving this session` 或 `country pin has no usable egress`。`/admin/state` 的 `sessions`、`lastError`、`probeFailures` 可追。

**Q: 可以用一個 rotating gateway 當多個 IP 嗎？**
A: 不建議。Rotating gateway 每次連線可能換 IP，session affinity 與 quota 記帳都會失準；除非 provider 保證 sticky session，且你能用 `verify-proxies` 驗證同一 session 的出口穩定。

**Q: 為什麼 direct 模式也會被限？**
A: 你的 host IP 就是一個桶；本機 OpenCode、其他工具、瀏覽器都可能共用。Gateway 只統計經由自己轉發的 `requestsToday`。

---

## 7. 參考資料

- OpenCode Zen handler / IP limiter（v2 branch）：
  - `packages/console/app/src/routes/zen/util/handler.ts`
  - `packages/console/app/src/routes/zen/util/ipRateLimiter.ts`
  - `packages/console/app/src/routes/zen/util/trialLimiter.ts`
- GitHub issue #55816（free limit 公開）、#158（`opencode2api` 的 quota 量測）、#57323（IP flagged as abusive）、#58995（第三方 client 的 429）。
- OpenCode 官方文件：`https://opencode.ai/docs/`、`https://opencode.ai/docs/console`。
- OpenCode Zen 模型目錄：`https://opencode.ai/zen/v1/models`。

