export function renderAdminConsoleHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>opencode-gateway Console</title>
  <style>
    :root {
      --bg: #0b101b;
      --panel: #131b2e;
      --panel2: #19233c;
      --border: #253352;
      --text: #e5ecf6;
      --muted: #8ea0c0;
      --accent: #3b82f6;
      --accent-h: #2563eb;
      --ok: #22c55e;
      --warn: #f59e0b;
      --err: #ef4444;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans TC", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.45;
    }
    .wrap { max-width: 1200px; margin: 0 auto; padding: 20px 16px 48px; }
    header {
      display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between;
      margin-bottom: 20px; padding-bottom: 14px; border-bottom: 1px solid var(--border);
    }
    h1 { font-size: 20px; margin: 0; display: flex; align-items: center; gap: 10px; }
    h2 { font-size: 15px; margin: 0 0 12px; color: var(--muted); font-weight: 600; text-transform: uppercase; letter-spacing: .04em; }
    .badge {
      display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600;
      padding: 3px 9px; border-radius: 999px; border: 1px solid var(--border); background: var(--panel2);
    }
    .badge.ok { color: #86efac; border-color: rgba(34,197,94,.4); background: rgba(34,197,94,.12); }
    .badge.warn { color: #fde68a; border-color: rgba(245,158,11,.4); background: rgba(245,158,11,.12); }
    .badge.err { color: #fca5a5; border-color: rgba(239,68,68,.4); background: rgba(239,68,68,.12); }
    .controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    button {
      background: var(--panel2); color: var(--text); border: 1px solid var(--border);
      padding: 7px 12px; border-radius: 8px; font-size: 13px; font-weight: 500; cursor: pointer;
    }
    button:hover:not(:disabled) { border-color: var(--accent); }
    button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    button.primary:hover:not(:disabled) { background: var(--accent-h); }
    button:disabled { opacity: .5; cursor: not-allowed; }
    input, select, textarea {
      background: #0d1424; color: var(--text); border: 1px solid var(--border);
      border-radius: 8px; padding: 8px 10px; font-size: 13px; font-family: inherit;
    }
    input:focus, select:focus, textarea:focus { outline: none; border-color: var(--accent); }
    .card {
      background: var(--panel); border: 1px solid var(--border); border-radius: 12px;
      padding: 16px; margin-bottom: 16px;
    }
    .login-box { max-width: 440px; margin: 72px auto; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 16px; }
    .stat { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; }
    .stat .k { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
    .stat .v { font-size: 20px; font-weight: 700; font-family: var(--mono); }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--border); white-space: nowrap; }
    th { color: var(--muted); font-weight: 600; font-size: 12px; }
    td.mono, .mono { font-family: var(--mono); }
    .err-text { color: #fca5a5; font-size: 12px; white-space: normal; max-width: 340px; }
    .muted { color: var(--muted); font-size: 12px; }
    .hidden { display: none !important; }
    .row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    pre {
      background: #090e18; border: 1px solid var(--border); border-radius: 8px;
      padding: 12px; font-family: var(--mono); font-size: 12px; overflow-x: auto; white-space: pre-wrap;
      margin: 10px 0 0;
    }
    label { font-size: 12px; color: var(--muted); display: block; margin-bottom: 4px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div id="loginView" class="card login-box">
      <h1 style="margin-bottom:8px;">opencode-gateway Console</h1>
      <p class="muted" style="margin:0 0 14px;">輸入 Admin Token 查看出口 IP 池、每日配額、即時請求紀錄與手動測試。</p>
      <form id="loginForm" class="row" style="align-items:stretch;">
        <input id="tokenInput" type="password" placeholder="x-admin-token" style="flex:1; min-width:220px;" required />
        <button type="submit" class="primary">登入 Console</button>
      </form>
      <p id="loginErr" class="err-text hidden" style="margin-top:10px;"></p>
    </div>

    <div id="appView" class="hidden">
      <header>
        <div>
          <h1>
            opencode-gateway Console
            <span id="readyBadge" class="badge">checking</span>
            <span id="modeBadge" class="badge mono">-</span>
          </h1>
          <div class="muted" id="metaLine" style="margin-top:4px;"></div>
        </div>
        <div class="controls">
          <label style="display:inline-flex;align-items:center;gap:6px;margin:0;cursor:pointer;">
            <input id="autoRefresh" type="checkbox" checked /> 自動刷新 (10s)
          </label>
          <button id="refreshBtn" type="button">立即刷新</button>
          <button id="probeBtn" type="button">Probe 全部出口</button>
          <button id="reloadBtn" type="button">Reload 設定</button>
          <button id="logoutBtn" type="button">登出</button>
        </div>
      </header>

      <div id="actionMsg" class="muted" style="margin:-8px 0 12px;"></div>

      <div class="grid" id="summaryGrid"></div>

      <div class="card">
        <h2>Egress IP Pool (出口路由池)</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Route ID</th>
                <th>Tier</th>
                <th>國家</th>
                <th>真實出口 IP</th>
                <th>狀態</th>
                <th>延遲</th>
                <th>併發 / Session</th>
                <th>RPM</th>
                <th>今日請求</th>
                <th>冷卻 / 封鎖至</th>
                <th>錯誤</th>
              </tr>
            </thead>
            <tbody id="routesBody"></tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <h2>線上路由測試（需要 API Key）</h2>
        <div class="row" style="margin-bottom:8px;">
          <div style="flex:1; min-width:220px;">
            <label for="apiKeyInput">API Key (Authorization Bearer / x-api-key)</label>
            <input id="apiKeyInput" type="password" placeholder="sk-oc-..." style="width:100%;" />
          </div>
          <div style="min-width:160px;">
            <label for="endpointSelect">端點</label>
            <select id="endpointSelect" style="width:100%;">
              <option value="responses">OpenAI /v1/responses</option>
              <option value="messages">Anthropic /v1/messages</option>
            </select>
          </div>
          <div style="min-width:210px;">
            <label for="modelSelect">模型</label>
            <select id="modelSelect" style="width:100%;"></select>
          </div>
          <div style="min-width:170px;">
            <label for="sessionInput">Session Key (決定黏著哪個 IP)</label>
            <input id="sessionInput" type="text" placeholder="留空每次隨機新 session" style="width:100%;" />
          </div>
        </div>
        <div class="row" style="align-items:flex-end;">
          <div style="flex:1; min-width:260px;">
            <label for="promptInput">測試訊息</label>
            <input id="promptInput" type="text" value="Reply with exactly: CONSOLE OK" style="width:100%;" />
          </div>
          <button id="sendTestBtn" type="button" class="primary">送出測試請求</button>
        </div>
        <pre id="testOut" class="hidden"></pre>
      </div>

      <div class="card">
        <h2>最近請求紀錄 (Request Log)</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>時間</th>
                <th>端點</th>
                <th>模型</th>
                <th>Route</th>
                <th>HTTP</th>
                <th>延遲</th>
                <th>Tokens (In / Out)</th>
                <th>錯誤</th>
              </tr>
            </thead>
            <tbody id="logsBody"></tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <h2>可用免費模型 (<span id="modelsCount">0</span>)</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>ID</th>
                <th>名稱</th>
                <th>Context / Output</th>
                <th>能力</th>
              </tr>
            </thead>
            <tbody id="modelsBody"></tbody>
          </table>
        </div>
      </div>
    </div>
  </div>

  <script>
    const TOKEN_KEY = "oc_gateway_admin_token";
    const APIKEY_KEY = "oc_gateway_test_apikey";
    const $ = (id) => document.getElementById(id);

    let timer = null;

    function getToken() { return sessionStorage.getItem(TOKEN_KEY) || ""; }
    function setToken(v) { if (v) sessionStorage.setItem(TOKEN_KEY, v); else sessionStorage.removeItem(TOKEN_KEY); }
    function esc(s) {
      return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
    }
    function fmtTime(ms) {
      if (!ms) return "-";
      const d = new Date(ms);
      return d.toLocaleTimeString("zh-TW", { hour12: false }) + "." + String(d.getMilliseconds()).padStart(3, "0");
    }
    function fmtIso(iso) {
      if (!iso) return "-";
      const d = new Date(iso);
      return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("zh-TW", { hour12: false });
    }

    async function api(path, opts = {}) {
      const headers = new Headers(opts.headers || {});
      headers.set("x-admin-token", getToken());
      const res = await fetch(path, { ...opts, headers });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      if (!res.ok) {
        const msg = json?.error?.message || text || ("HTTP " + res.status);
        const err = new Error(msg);
        err.status = res.status;
        throw err;
      }
      return json;
    }

    function showLogin(msg) {
      if (timer) { clearInterval(timer); timer = null; }
      $("appView").classList.add("hidden");
      $("loginView").classList.remove("hidden");
      if (msg) {
        $("loginErr").textContent = msg;
        $("loginErr").classList.remove("hidden");
      } else {
        $("loginErr").classList.add("hidden");
      }
    }

    function showApp() {
      $("loginView").classList.add("hidden");
      $("appView").classList.remove("hidden");
      if (!$("apiKeyInput").value && sessionStorage.getItem(APIKEY_KEY)) {
        $("apiKeyInput").value = sessionStorage.getItem(APIKEY_KEY);
      }
    }

    function renderState(state, logsData) {
      const pool = state.pool || {};
      const routes = pool.routes || [];
      const usage = state.usage || {};
      const cfg = state.config || {};
      const models = state.models || [];

      const readyBadge = $("readyBadge");
      readyBadge.textContent = pool.ready ? "READY" : "NOT READY";
      readyBadge.className = "badge " + (pool.ready ? "ok" : "err");
      $("modeBadge").textContent = "mode=" + (pool.mode || "-") + " direct=" + (cfg.allowDirect ? "on" : "off");
      $("metaLine").textContent = "Upstream: " + (cfg.upstreamBaseUrl || "-") + " | Default model: " + (cfg.defaultModel || "-") + " | 更新於 " + new Date().toLocaleTimeString("zh-TW", { hour12: false });

      const healthyCount = routes.filter((r) => r.healthy === "healthy" && !r.blockedUntil && !r.cooldownUntil).length;
      const totalRequestsToday = routes.reduce((acc, r) => acc + (r.requestsToday || 0), 0);
      const blockedCount = routes.filter((r) => !!r.blockedUntil).length;

      const rpmCapText = cfg.routeRpm > 0 ? cfg.routeRpm + " RPM" : "無 RPM 上限";
      const concCapText = cfg.maxConcurrentPerRoute > 0 ? cfg.maxConcurrentPerRoute + " 併發" : "無併發上限";
      const rateLimitSummary =
        cfg.routeRpm <= 0 && cfg.maxConcurrentPerRoute <= 0 ? "無限制（單人模式）" : rpmCapText + " / " + concCapText;
      $("summaryGrid").innerHTML = [
        ["可用出口 / 總出口", healthyCount + " / " + routes.length],
        ["今日請求 / 額度封鎖", totalRequestsToday + " / " + blockedCount],
        ["24h 總請求 / 錯誤", (usage.requests24h ?? 0) + " / " + (usage.errors24h ?? 0)],
        ["24h 平均延遲", usage.avgLatencyMs != null ? usage.avgLatencyMs + " ms" : "-"],
        ["單出口限速", rateLimitSummary],
        ["額度策略", "上游 429 動態切換（無本地上限）"],
      ].map(([k, v]) => '<div class="stat"><div class="k">' + esc(k) + '</div><div class="v">' + esc(v) + "</div></div>").join("");

      $("routesBody").innerHTML = routes.map((r) => {
        const cls = r.healthy === "healthy" && !r.blockedUntil && !r.cooldownUntil ? "ok" : r.healthy === "unhealthy" ? "err" : "warn";
        const statusText = r.blockedUntil ? "quota blocked" : r.cooldownUntil ? "cooldown" : (r.healthy || "unknown");
        const lat = r.ewmaLatencyMs ?? r.latencyMs;
        const limitAt = r.blockedUntil || r.cooldownUntil;
        const rpmCap = cfg.routeRpm > 0 ? cfg.routeRpm : "無限";
        return "<tr>"
          + '<td class="mono">' + esc(r.id) + "</td>"
          + '<td class="mono">T' + esc(r.tier ?? 1) + "</td>"
          + "<td>" + esc(r.country || "-") + "</td>"
          + '<td class="mono">' + esc(r.egressIp || "-") + "</td>"
          + '<td><span class="badge ' + cls + '">' + esc(statusText) + "</span></td>"
          + '<td class="mono">' + (lat != null ? esc(lat + " ms") : "-") + "</td>"
          + '<td class="mono">' + esc((r.active ?? 0) + " / " + (r.sessions ?? 0)) + "</td>"
          + '<td class="mono">' + esc((r.rpm ?? 0) + " / " + rpmCap) + "</td>"
          + '<td class="mono">' + esc(r.requestsToday ?? 0) + "</td>"
          + '<td class="mono">' + esc(fmtIso(limitAt)) + "</td>"
          + '<td class="err-text">' + esc(r.lastError || "") + "</td>"
          + "</tr>";
      }).join("");

      const logs = logsData?.logs || [];
      $("logsBody").innerHTML = logs.length === 0
        ? '<tr><td colspan="8" class="muted">尚無請求紀錄</td></tr>'
        : logs.map((l) => {
            const cls = l.status >= 200 && l.status < 300 ? "ok" : l.status >= 500 ? "err" : "warn";
            const toks = (l.tokens_in != null || l.tokens_out != null) ? ((l.tokens_in ?? 0) + " / " + (l.tokens_out ?? 0)) : "-";
            return "<tr>"
              + '<td class="mono">' + esc(fmtTime(l.at)) + "</td>"
              + '<td class="mono">' + esc(l.endpoint) + "</td>"
              + '<td class="mono">' + esc(l.model || "-") + "</td>"
              + '<td class="mono">' + esc(l.route_id || "-") + "</td>"
              + '<td><span class="badge ' + cls + '">' + esc(l.status) + "</span></td>"
              + '<td class="mono">' + (l.latency_ms != null ? esc(l.latency_ms + " ms") : "-") + "</td>"
              + '<td class="mono">' + esc(toks) + "</td>"
              + '<td class="err-text">' + esc(l.error || "") + "</td>"
              + "</tr>";
          }).join("");

      $("modelsCount").textContent = String(models.length);
      $("modelsBody").innerHTML = models.map((m) => {
        const caps = [m.tools ? "tools" : null, m.vision ? "vision" : null, m.reasoning ? "reasoning" : null].filter(Boolean).join(", ");
        return "<tr>"
          + '<td class="mono">' + esc(m.id) + "</td>"
          + "<td>" + esc(m.name) + "</td>"
          + '<td class="mono">' + esc((m.context || "-") + " / " + (m.output || "-")) + "</td>"
          + '<td class="mono">' + esc(caps || "text") + "</td>"
          + "</tr>";
      }).join("");

      const select = $("modelSelect");
      const prev = select.value;
      select.innerHTML = models.map((m) => '<option value="' + esc(m.id) + '">' + esc(m.id) + "</option>").join("");
      if (prev && models.some((m) => m.id === prev)) select.value = prev;
      else if (cfg.defaultModel && models.some((m) => m.id === cfg.defaultModel)) select.value = cfg.defaultModel;
    }

    function clearSessionView() {
      setToken("");
      sessionStorage.removeItem(APIKEY_KEY);
      $("tokenInput").value = "";
      $("apiKeyInput").value = "";
      $("testOut").textContent = "";
      $("testOut").classList.add("hidden");
    }

    async function loadAll() {
      const wasLoggedOut = $("appView").classList.contains("hidden");
      try {
        const [state, logs] = await Promise.all([api("/admin/state"), api("/admin/logs")]);
        showApp();
        renderState(state, logs);
      } catch (err) {
        if (err.status === 401) {
          clearSessionView();
          showLogin("Admin Token 無效或已失效");
        } else if (wasLoggedOut) {
          showLogin("載入失敗: " + err.message);
        } else {
          $("actionMsg").textContent = "載入失敗: " + err.message;
        }
      }
    }

    function syncTimer() {
      if (timer) { clearInterval(timer); timer = null; }
      if ($("autoRefresh").checked && getToken()) {
        timer = setInterval(() => void loadAll(), 10000);
      }
    }

    $("loginForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      setToken($("tokenInput").value.trim());
      $("loginErr").classList.add("hidden");
      await loadAll();
      syncTimer();
    });

    $("logoutBtn").addEventListener("click", () => {
      clearSessionView();
      showLogin();
    });
    $("autoRefresh").addEventListener("change", syncTimer);
    $("refreshBtn").addEventListener("click", () => void loadAll());

    $("probeBtn").addEventListener("click", async () => {
      $("probeBtn").disabled = true;
      $("actionMsg").textContent = "正在探測所有出口 IP 與延遲...";
      try {
        await api("/admin/probe", { method: "POST" });
        $("actionMsg").textContent = "Probe 完成";
        await loadAll();
      } catch (err) {
        $("actionMsg").textContent = "Probe 失敗: " + err.message;
      } finally {
        $("probeBtn").disabled = false;
      }
    });

    $("reloadBtn").addEventListener("click", async () => {
      $("reloadBtn").disabled = true;
      $("actionMsg").textContent = "正在重新讀取 proxies.txt 並刷新模型...";
      try {
        const res = await api("/admin/reload", { method: "POST" });
        $("actionMsg").textContent = "已重新載入 " + (res.proxies ?? 0) + " 條 proxy";
        await loadAll();
      } catch (err) {
        $("actionMsg").textContent = "Reload 失敗: " + err.message;
      } finally {
        $("reloadBtn").disabled = false;
      }
    });

    $("sendTestBtn").addEventListener("click", async () => {
      const apiKey = $("apiKeyInput").value.trim();
      const out = $("testOut");
      out.classList.remove("hidden");
      if (!apiKey) {
        out.textContent = "請先填寫 API Key (sk-oc-...)";
        return;
      }
      sessionStorage.setItem(APIKEY_KEY, apiKey);
      const kind = $("endpointSelect").value;
      const model = $("modelSelect").value;
      const prompt = $("promptInput").value || "hi";
      const session = $("sessionInput").value.trim() || ("console-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7));
      $("sendTestBtn").disabled = true;
      out.textContent = "請求送出中 (session=" + session + ")...";
      try {
        const headers = {
          "content-type": "application/json",
          "x-gateway-session": session,
        };
        let url = "/v1/responses";
        let payload = { model, input: prompt, stream: false };
        if (kind === "messages") {
          url = "/v1/messages";
          headers["x-api-key"] = apiKey;
          headers["anthropic-version"] = "2023-06-01";
          payload = { model, max_tokens: 256, messages: [{ role: "user", content: prompt }], stream: false };
        } else {
          headers["authorization"] = "Bearer " + apiKey;
        }
        const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) });
        const bodyText = await res.text();
        let pretty = bodyText;
        try { pretty = JSON.stringify(JSON.parse(bodyText), null, 2); } catch {}
        out.textContent =
          "HTTP " + res.status + "\\n" +
          "x-egress-route: " + (res.headers.get("x-egress-route") || "-") + "\\n" +
          "x-egress-ip: " + (res.headers.get("x-egress-ip") || "-") + "\\n" +
          "x-gateway-attempts: " + (res.headers.get("x-gateway-attempts") || "-") + "\\n\\n" +
          pretty;
        await loadAll();
      } catch (err) {
        out.textContent = "錯誤: " + err.message;
      } finally {
        $("sendTestBtn").disabled = false;
      }
    });

    if (getToken()) {
      void loadAll();
      syncTimer();
    }
  </script>
</body>
</html>
`;
}
