# Error triage：2026-12-11 上游／Gateway 日誌

這份紀錄回答一個問題：**目前的錯誤中，哪些是 Gateway 沒配置好，哪些是上游或舊實驗留下的？**

## 資料來源

```bash
# process log（只記 info 以上；429 不會進 error log）
tail -100 logs/gateway.log

# 逐筆 request（來源：SQLite request_log）
GET /admin/logs?limit=200
```

`/admin/state` 的 `usage.errors24h` 是「最近 24 小時 status >= 400」的總數，內含 00:15–00:45 的舊資料；它不會區分新舊部署。

## 分類結果

| 時間（UTC） | 筆數 | Status | 來源 | 判定 |
|---|---:|---:|---|---|
| 00:15–00:45 | 16 | 429 | 上游 `FreeUsageLimitError` | 舊的 `direct`／舊 IP 實驗；當時 IP 配額已耗尽。**非現行設定**。 |
| 00:16–00:45 | 14 | 429 | Gateway `No egress route has free-tier quota remaining` | 同上；Gateway 主動擋掉已耗尽的路由。**非現行設定**。 |
| 05:30、06:12 | 4 | 429 | Gateway `All egress routes are at their concurrency, RPM or session isolation limit` | 同一個 session 在一分鐘內打同一條 route 超過 `ROUTE_RPM=10`。**設計上的背壓**。 |
| 05:30、06:12 | 2 | 503 | Gateway `No healthy egress route is available` | 該 session 被國家鎖釘在唯一一條 route；該 route 當下被 probe 判 unhealthy，其他國家節點沒有進入候選。**設定/邏輯問題，已修**。 |
| 07:02–07:04 | 5 | 429 | Gateway `No egress route has free-tier quota remaining` | `wg-isb-c03`（PK）達到 `DAILY_REQUEST_CAP=150`；已綁定的 session 仍被釘在該 route，沒有改用其他還有額度的出口。**邏輯問題，已修**。 |

現行 `proxy_only` 部署（6 條 WireGuard 出口）自 03:42 起，截至 06:25 UTC：

- 236 筆 200。
- 0 筆上游 403 `FreeTierError`。
- 0 筆上游 5xx。
- 0 筆新的上游 `FreeUsageLimitError`。
- 只有上述 4 筆 RPM 429 與 2 筆 503；兩者都是 Gateway 自己產生的，不是上游拒絕。

> `utm_source=gateway` 是上游拒絕頁的通用 campaign 參數，不代表 Gateway 被點名。

## 503 的根因

`LOCK_COUNTRY=1` 的原始實作把「session 上次所在的國家」當成硬性候選條件。這個部署每個國家只有一條 route，於是：

1. Session 第一次命中 `wg-otp-a06`（RO），之後候選只剩這一條。
2. 該 route 被 probe 標成 unhealthy（或進入 cooldown）。
3. 其他 5 條健康 route 因國家不符被排除，`acquire()` 最後回 503。

單次 probe 失敗就隔離，讓這個情況更容易發生；probe 若在真實請求成功後才回來，還會把正在服務的 route 重新標成 unhealthy。

## Pinned quota 429 的根因

1. 一個長時間執行的 agent session 被 affinity 釘在 `wg-isb-c03`（PK）。
2. 該出口當日累計到 150 筆，`release()` 把它停到 UTC 重置。
3. 下一次請求進入 `acquireFrom()`，affinity route 的 `isUsable()` 回 `quota`。因為已開始的 session 會傳 `allowQuotaFailover=false`，舊程式直接丟 429，沒有查看其他 5 條還有額度的出口。
4. `LOCK_COUNTRY=1` 又讓候選只剩 PK 這一條，所以最後的 quota 429 訊息看起來像「整個池都沒額度」，實際上是「這個 session 被釘住的 IP 沒額度」。

同時間的 8788 測試 Gateway 使用獨立 `DB_PATH`、獨立 port、獨立 SOCKS5 routes，沒有參與正式池的 quota 記帳；正式池的 150 筆主要是該長時間 session 與少量 production 驗證請求。

## 修正

- **軟性國家鎖**：先嘗試同國；若同國全部 unhealthy/cooldown、RPM/併發滿載，或 pinned IP 的每日 quota 已耗盡，且其他國家仍有健康可用節點時，清除 affinity、同國優先找替代，沒有才跨國；只有全部可用出口都在冷卻、滿載或耗盡時才回 429。
- **Pinned quota failover**：affinity route 的 `quota` 不再直接回 429；立即清除 affinity、排除該 route，改選還有額度的出口。本地 response store 會重放完整 context，所以 `previous_response_id` 跨 IP 仍可解析。
- **Quota 錯誤碼**：只有在所有候選 route 都沒額度時才回 `429 egress_quota_exhausted`；單一 route 耗尽會先嘗試替代。
- **Runner quota retry**：上游回 `FreeUsageLimitError` 且池中還有其他可用 route 時，換一次出口；沒有替代才把 429 回給 client。
- **Session country 更新**：`setSessionRoute()` 改為直接寫入新 route 的國家，避免跨國 failover 後被舊國家過濾掉新 affinity。
- **Probe 抗抖動**：連續 `PROBE_FAILURE_THRESHOLD`（預設 2）次失敗才隔離；probe 期間有真實請求成功就丟棄該次結果；每支 probe 有硬性 deadline。
- **Pinned route 健康失敗**：立即清除 affinity，不再等 2.5 秒後回 503。
- **日誌補強**：非串流錯誤與串流中斷現在會記錄 `route_id` 與實際 status（499/502），不再把中斷的串流記成 200。
- **Stats**：`errors24h` 排除 client 主動取消的 499。

## 驗證

```bash
bun test
bunx tsc --noEmit
curl -H "x-admin-token: $ADMIN_TOKEN" https://<gateway>/admin/state
```

預期：

- `ready: true`，6 條 route healthy。
- 新的 429 若是 RPM/併發，response body 會明確說是 Gateway 限流，並帶 `Retry-After`。
- 不應再出現因單一 pinned route 健康失敗而產生的 `No healthy egress route is available`。
- 已綁定 session 的 pinned IP 若達每日上限，下一個請求應由另一條 route 回 200，`x-egress-route` 改變、`x-egress-ip` 改變，且 `previous_response_id` 仍可解析。
- 只有全部出口都沒額度時才回 `429 egress_quota_exhausted`，不會再把單一 IP 耗尽誤報成整個池耗尽。

## IPVanish SOCKS5 實測與原本失敗原因（2026-12-11）

針對使用者提供的 17 條 `socks5://...@<city>.socks.ipvanish.com:1080`，於遠端獨立環境（`8788` + `data/test-socks.db`）與正式池（`8787`）完成傳輸層與上游實際推理驗證：

- **原本失敗原因**：
  1. **協定不相容**：Bun `fetch({ proxy })` 目前不原生支援 `socks5://`，必須先經內建 `scripts/socks5-bridge.ts` 轉為 loopback HTTP CONNECT。
  2. **舊版 bridge 提前中止**：早期測試時 bridge log 出現 `client closed before CONNECT` / `read ECONNRESET` 後隨即收到 `SIGTERM` 關閉，導致後續對本地 port 的連線以 13–15 ms 快速失敗。
  3. **共享 IP 當日配額已耗盡**：17 條中有 14 條共享出口 IP 在 00:30–00:45 UTC 區間已撞到上游 `429 FreeUsageLimitError`，配額重置時間落在 `2026-12-12T00:01–00:45 UTC`（符合各 IP `Retry-After`）。
- **實測結果（17 條全測）**：
  - **傳輸層**：經 `scripts/socks5-bridge.ts`（`127.0.0.1:19201–19217`）後，17/17 皆可連通並各自取得獨立出口 IP 與國家（含 AU、CA、IT、NL、SG、ES、GB 與 10 個 US 城市）。
  - **上游推理（`deepseek-v4.1-flash-free`）**：
    - **3 條立即可用回 `200 OK`**：`socks-tor`（CA，`104.36.180.119`，`test-socks` 2440 ms / 正式池 1612 ms）、`socks-atl`（US，`216.131.75.250`，4785 ms）、`socks-nyc`（US，`216.131.82.248`，3821 ms）。
    - **14 條回 `429 FreeUsageLimitError`**：`socks-mel`、`socks-lin`、`socks-ams`、`socks-sin`、`socks-mad`、`socks-lon`、`socks-iad`、`socks-chi`、`socks-cvg`、`socks-dal`、`socks-lax`、`socks-mia`、`socks-phx`、`socks-sjc`，皆為一般 per-IP 每日配額耗盡，無 `403 FreeTierError`，也無 IPVanish ASN 連鎖封鎖。
  - **延遲與穩定度差異**：6 條 WireGuard probe 延遲為 447–2283 ms；SOCKS5 則介於 349 ms（`socks-sin`）至 11428 ms（`socks-lin`），`socks-mia` 曾出現 `20004 ms` probe timeout 與 `read ECONNRESET`。
- **現行正式池**：已將 17 條 SOCKS5 透過常駐 `socks5-bridge.ts` 併入正式 `proxies.txt`，與原本 6 條 WireGuard 組成 **23 條**混合出口池（當下立即可用 8 條：5 條 WireGuard + 3 條 SOCKS5；其餘 14 條 SOCKS5 與 1 條達本地上限的 `wg-isb-c03` 會在各自 UTC 重置時間過後自動恢復）。因池評分以 EWMA 延遲（ms）與 tier 懲罰（`(tier - 1) × 250` ms）為主，低延遲的 WireGuard 仍會優先承接主力流量，SOCKS5 作為額外容量與備援。
