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

## 修正

- **軟性國家鎖**：先嘗試同國；若同國全部 unhealthy/cooldown，清除 affinity 並跨國選健康節點。quota/RPM 滿載仍回 429，不會為了繞限流而跨國。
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
