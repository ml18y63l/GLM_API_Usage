"use strict";

/* ============================================================
   GLM 团队版用量面板 —— 前端逻辑

   接口：GET /api/quota（本机服务转发到智谱团队版额度接口）
   响应解析与 cc-switch 的 parse_zhipu_token_tiers 对齐：
   - 只认 TOKENS_LIMIT / CREDIT_LIMIT 条目（忽略 TIME_LIMIT 等）
   - unit=3 → 5 小时窗口；unit=6 → 周窗口；缺失时按重置时间启发式兜底
   - percentage 为已用百分比；nextResetTime 为毫秒时间戳
   ============================================================ */

const STORAGE = {
  config: "glmUsageConfig",
  theme: "glmTheme",
  auto: "glmAutoRefresh",
  interval: "glmRefreshInterval",
};

// 自动刷新间隔档位：60 秒 / 5 分钟 / 10 分钟 / 30 分钟
const INTERVALS = [60_000, 300_000, 600_000, 1_800_000];
const DEFAULT_INTERVAL = 60_000;
const PARAMS = new URLSearchParams(location.search);
const DEMO = PARAMS.get("demo") === "1";
const THEME_PARAM = PARAMS.get("theme");
// ?interval=60000|300000|600000|1800000 仅预览用，不写入存储
const INTERVAL_PARAM = Number(PARAMS.get("interval"));

/* ---------- 元素引用 ---------- */

const $ = (id) => document.getElementById(id);

const els = {
  html: document.documentElement,
  themeToggle: $("themeToggle"),
  levelChip: $("levelChip"),
  errorBanner: $("errorBanner"),
  demoBanner: $("demoBanner"),
  configCard: $("configCard"),
  configState: $("configState"),
  configForm: $("configForm"),
  fKey: $("fKey"),
  fOrg: $("fOrg"),
  fProj: $("fProj"),
  keyToggle: $("keyToggle"),
  autoRefresh: $("autoRefresh"),
  intervalSelect: $("intervalSelect"),
  nextRefresh: $("nextRefresh"),
  refreshBtn: $("refreshBtn"),
  lastUpdated: $("lastUpdated"),
  tiles: {
    fiveHour: makeTileRefs("5h"),
    weekly: makeTileRefs("Week"),
  },
  raw: {
    level: $("rawLevel"),
    fiveHour: $("raw5"),
    fiveHourReset: $("raw5r"),
    weekly: $("rawW"),
    weeklyReset: $("rawWr"),
    time: $("rawTime"),
    json: $("rawJson"),
  },
};

function makeTileRefs(suffix) {
  return {
    article: $("tile" + (suffix === "5h" ? "5h" : "Week")),
    chip: $("chip" + suffix),
    chipText: $("chip" + suffix + "Text"),
    value: $("v" + suffix),
    unit: $("u" + suffix),
    meter: $("meter" + suffix),
    fill: $("fill" + suffix),
    foot: $("foot" + suffix),
  };
}

/* ---------- 状态 ---------- */

let config = { apiKey: "", orgId: "", projId: "" };
let lastGood = null; // { slots: {fiveHour, weekly}, level, at }
let refreshTimer = null;
let nextAt = 0;
let refreshing = false;
let refreshIntervalMs = DEFAULT_INTERVAL; // init() 里按存储 / URL 参数覆盖

class AppError extends Error {}

/* ---------- 格式化 ---------- */

function fmtPct(p) {
  const r = Math.round(p * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function fmtShort(ts) {
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtFull(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function fmtRemaining(ms) {
  if (ms <= 0) return "已到重置时间";
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return "不到 1 分钟";
  if (mins < 60) return `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const rmins = mins % 60;
  if (hours < 48) return rmins ? `${hours} 小时 ${rmins} 分` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const rhours = hours % 24;
  return rhours ? `${days} 天 ${rhours} 小时` : `${days} 天`;
}

function fmtCountdown(ms) {
  const secs = Math.max(0, Math.ceil(ms / 1000));
  if (secs < 60) return `${secs} 秒`;
  const mins = Math.floor(secs / 60);
  const r = secs % 60;
  return r ? `${mins} 分 ${r} 秒` : `${mins} 分钟`;
}

function countdownText(reset) {
  if (reset == null) return "重置时间未提供";
  const remaining = reset - Date.now();
  if (remaining <= 0) return "已到重置时间，等待下次刷新";
  return `约 ${fmtRemaining(remaining)}后重置（${fmtShort(reset)}）`;
}

/* ---------- 响应解析（与 cc-switch 对齐） ---------- */

function classifyByUnit(item) {
  const unit = Number(item && item.unit);
  if (unit === 3) return "fiveHour";
  if (unit === 6) return "weekly";
  return null;
}

function parseLimits(data) {
  const out = { fiveHour: null, weekly: null };
  if (!data || !Array.isArray(data.limits)) return out;

  const unclassified = [];
  for (const item of data.limits) {
    if (!item || typeof item !== "object") continue;
    const type = String(item.type || "").toLowerCase();
    if (type !== "tokens_limit" && type !== "credit_limit") continue;

    const pctNum = Number(item.percentage);
    const resetNum = Number(item.nextResetTime);
    const entry = {
      pct: Number.isFinite(pctNum) ? pctNum : 0,
      reset: Number.isFinite(resetNum) && resetNum > 0 ? resetNum : null,
    };

    const slot = classifyByUnit(item);
    if (slot && !out[slot]) {
      out[slot] = entry;
    } else if (!slot) {
      unclassified.push(entry);
    }
  }

  // 兜底：无 unit 的条目，无重置时间的优先归 5 小时（5 小时桶在 0% 状态下可能没有 reset），
  // 其余按重置时间升序依次填入仍空缺的槽位（智谱最多两条 TOKENS_LIMIT，多余忽略）
  unclassified.sort((a, b) => (a.reset ?? -Infinity) - (b.reset ?? -Infinity));
  for (const entry of unclassified) {
    if (!out.fiveHour) out.fiveHour = entry;
    else if (!out.weekly) out.weekly = entry;
  }
  return out;
}

function parseQuota(body) {
  if (body && body.success === false) {
    const msg = typeof body.msg === "string" ? body.msg : "未知业务错误";
    const code = Number(body.code);
    // 智谱的鉴权失败常以 HTTP 200 + 业务码 401/403 返回（实测），
    // 另有 1000 系错误码与「令牌/身份」相关文案
    const authy =
      [401, 403, 1000, 1001, 1002, 1003].includes(code) ||
      /token|auth|unauthor|令牌|鉴权|身份|incorrect|expired/i.test(msg);
    if (authy) {
      throw new AppError(
        `鉴权失败（code ${code}）—— 请检查 API Key、组织 ID、项目 ID 是否正确（接口返回：${msg}）`
      );
    }
    const compact = msg.replace(/[\s_-]/g, "").toLowerCase();
    if (
      compact.includes("codingplan") &&
      /不存在|没有|未开通|not exist|not found|not have|not subscribed|no coding plan/i.test(msg)
    ) {
      throw new AppError(`该 API Key 未开通 Coding Plan 套餐（接口返回：${msg}）`);
    }
    throw new AppError(`接口业务错误：${msg}`);
  }
  const data = body && body.data;
  if (!data || typeof data !== "object") {
    throw new AppError("响应缺少 data 字段 —— 接口形态可能已变化，请查看下方原始返回");
  }
  const slots = parseLimits(data);
  if (!slots.fiveHour && !slots.weekly) {
    throw new AppError("响应中没有 TOKENS_LIMIT 额度条目 —— 接口形态可能已变化，请查看下方原始返回");
  }
  return {
    level: typeof data.level === "string" ? data.level : "",
    slots,
    raw: body,
  };
}

/* ---------- 渲染 ---------- */

function severity(pct) {
  if (pct >= 100) return { sev: "crit", label: "已耗尽" };
  if (pct >= 90) return { sev: "crit", label: "即将耗尽" };
  if (pct >= 70) return { sev: "warn", label: "接近限额" };
  return null;
}

function renderTile(t, slot) {
  t.article.classList.toggle("nodata", !slot);
  t.article.classList.remove("stale");

  if (!slot) {
    t.value.textContent = "—";
    t.unit.hidden = true;
    t.fill.style.width = "0%";
    t.fill.style.minWidth = "0";
    t.meter.removeAttribute("data-sev");
    t.meter.setAttribute("aria-valuenow", "0");
    t.chip.hidden = true;
    t.foot.textContent = "该套餐未返回此窗口数据";
    return;
  }

  t.value.textContent = fmtPct(slot.pct);
  t.unit.hidden = false;
  t.fill.style.width = `${Math.max(0, Math.min(100, slot.pct))}%`;
  t.fill.style.minWidth = slot.pct > 0 ? "6px" : "0";

  const sev = severity(slot.pct);
  if (sev) {
    t.meter.setAttribute("data-sev", sev.sev);
    t.chip.className = `chip chip-${sev.sev}`;
    t.chipText.textContent = sev.label;
    t.chip.hidden = false;
  } else {
    t.meter.removeAttribute("data-sev");
    t.chip.hidden = true;
  }

  t.meter.setAttribute("aria-valuenow", String(Math.round(Math.max(0, Math.min(100, slot.pct)))));
  t.foot.textContent = countdownText(slot.reset);
}

function render(parsed, at) {
  lastGood = { slots: parsed.slots, level: parsed.level, at };

  renderTile(els.tiles.fiveHour, parsed.slots.fiveHour);
  renderTile(els.tiles.weekly, parsed.slots.weekly);

  // 套餐档位
  if (parsed.level) {
    els.levelChip.textContent = `套餐档位 ${parsed.level}`;
    els.levelChip.hidden = false;
  } else {
    els.levelChip.hidden = true;
  }

  // 数据明细
  els.raw.level.textContent = parsed.level || "—";
  els.raw.fiveHour.textContent = parsed.slots.fiveHour ? `${fmtPct(parsed.slots.fiveHour.pct)}%` : "—";
  els.raw.fiveHourReset.textContent =
    parsed.slots.fiveHour && parsed.slots.fiveHour.reset != null
      ? `${fmtFull(parsed.slots.fiveHour.reset)}（本地时间）`
      : "—";
  els.raw.weekly.textContent = parsed.slots.weekly ? `${fmtPct(parsed.slots.weekly.pct)}%` : "—";
  els.raw.weeklyReset.textContent =
    parsed.slots.weekly && parsed.slots.weekly.reset != null
      ? `${fmtFull(parsed.slots.weekly.reset)}（本地时间）`
      : "—";
  els.raw.time.textContent = fmtFull(at);
  try {
    els.raw.json.textContent = JSON.stringify(parsed.raw, null, 2);
  } catch {
    els.raw.json.textContent = "原始数据无法序列化";
  }

  els.lastUpdated.textContent = `已更新 ${fmtShort(at)}`;
}

/* ---------- 刷新流程 ---------- */

function setBanner(msg) {
  els.errorBanner.textContent = msg;
  els.errorBanner.hidden = false;
}

function clearBanner() {
  els.errorBanner.hidden = true;
  els.errorBanner.textContent = "";
}

function setRefreshing(busy) {
  refreshing = busy;
  els.refreshBtn.disabled = busy;
  els.refreshBtn.textContent = busy ? "查询中…" : "刷新";
}

function markStale() {
  els.tiles.fiveHour.article.classList.add("stale");
  els.tiles.weekly.article.classList.add("stale");
  if (lastGood) {
    els.lastUpdated.textContent = `已更新 ${fmtShort(lastGood.at)}（数据可能已过期）`;
  }
}

function handleRefreshError(err) {
  const msg = err instanceof AppError || err instanceof Error ? err.message : String(err);
  setBanner(msg);
  if (lastGood) {
    // 有上次成功数据：保持渲染并淡化，不闪空态
    markStale();
  } else {
    renderTile(els.tiles.fiveHour, null);
    renderTile(els.tiles.weekly, null);
    els.lastUpdated.textContent = "查询失败";
  }
}

function demoBody() {
  const now = Date.now();
  return {
    success: true,
    data: {
      level: "Max",
      limits: [
        { type: "TIME_LIMIT", percentage: 4 },
        {
          type: "TOKENS_LIMIT",
          unit: 3,
          number: 5,
          percentage: 23.4,
          nextResetTime: now + 2 * 3600_000 + 31 * 60_000,
        },
        {
          type: "TOKENS_LIMIT",
          unit: 6,
          number: 1,
          percentage: 68.2,
          nextResetTime: now + 3 * 86400_000 + 4 * 3600_000,
        },
      ],
    },
  };
}

async function refresh() {
  cancelScheduled();
  if (refreshing) return;

  if (DEMO) {
    try {
      render(parseQuota(demoBody()), Date.now());
      clearBanner();
    } catch (err) {
      handleRefreshError(err);
    }
    scheduleNext();
    return;
  }

  const { apiKey, orgId, projId } = config;
  if (!apiKey || !orgId || !projId) {
    setBanner("请先在上方填写 API Key、组织 ID 与项目 ID，然后保存");
    els.configCard.open = true;
    return;
  }

  setRefreshing(true);
  try {
    const resp = await fetch("/api/quota", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey, orgId, projId }),
    });
    const text = await resp.text();

    if (resp.status === 400) {
      let msg = "请求被拒绝（HTTP 400）";
      try { msg = JSON.parse(text).error || msg; } catch {}
      throw new AppError(msg);
    }
    if (resp.status === 401 || resp.status === 403) {
      throw new AppError(
        `鉴权失败（HTTP ${resp.status}）—— 请检查 API Key、组织 ID、项目 ID 是否正确`
      );
    }
    if (resp.status === 502) {
      let msg = "无法连接智谱服务（网络错误或超时）";
      try { msg = JSON.parse(text).error || msg; } catch {}
      throw new AppError(msg);
    }
    if (!resp.ok) {
      const snippet = text.length > 160 ? text.slice(0, 160) + "…" : text;
      throw new AppError(`查询失败（HTTP ${resp.status}）：${snippet}`);
    }

    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new AppError("接口响应不是合法 JSON —— 可能被网络或网关拦截");
    }

    render(parseQuota(body), Date.now());
    clearBanner();
  } catch (err) {
    handleRefreshError(err);
  } finally {
    setRefreshing(false);
    scheduleNext();
  }
}

/* ---------- 自动刷新与倒计时 ---------- */

function cancelScheduled() {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  nextAt = 0;
}

function scheduleNext() {
  cancelScheduled();
  if (!els.autoRefresh.checked) {
    els.nextRefresh.textContent = "";
    return;
  }
  nextAt = Date.now() + refreshIntervalMs;
  refreshTimer = setTimeout(() => refresh(), refreshIntervalMs);
}

function tick() {
  if (lastGood) {
    for (const key of ["fiveHour", "weekly"]) {
      const slot = lastGood.slots[key];
      if (slot && slot.reset != null) {
        els.tiles[key].foot.textContent = countdownText(slot.reset);
      }
    }
  }
  if (els.autoRefresh.checked && nextAt) {
    els.nextRefresh.textContent = `${fmtCountdown(nextAt - Date.now())}后自动刷新`;
  }
}

/* ---------- 配置 ---------- */

function loadInterval() {
  const saved = Number(localStorage.getItem(STORAGE.interval));
  return INTERVALS.includes(saved) ? saved : DEFAULT_INTERVAL;
}

function loadConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE.config) || "{}");
    return {
      apiKey: typeof saved.apiKey === "string" ? saved.apiKey : "",
      orgId: typeof saved.orgId === "string" ? saved.orgId : "",
      projId: typeof saved.projId === "string" ? saved.projId : "",
    };
  } catch {
    return { apiKey: "", orgId: "", projId: "" };
  }
}

function saveConfig() {
  localStorage.setItem(STORAGE.config, JSON.stringify(config));
}

function updateConfigState() {
  const ok = Boolean(config.apiKey && config.orgId && config.projId);
  els.configState.textContent = ok ? "已配置" : "未配置";
  els.configState.classList.toggle("is-ok", ok);
  return ok;
}

function onSubmit(event) {
  event.preventDefault();
  config = {
    apiKey: els.fKey.value.trim(),
    orgId: els.fOrg.value.trim(),
    projId: els.fProj.value.trim(),
  };
  if (!config.apiKey || !config.orgId || !config.projId) {
    setBanner("三项凭据均需填写：API Key、组织 ID、项目 ID");
    updateConfigState();
    return;
  }
  saveConfig();
  updateConfigState();
  clearBanner();
  els.configCard.open = false;
  refresh();
}

/* ---------- 主题 ---------- */

function resolvedTheme() {
  const attr = els.html.getAttribute("data-theme");
  if (attr === "light" || attr === "dark") return attr;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function onThemeToggle() {
  const next = resolvedTheme() === "dark" ? "light" : "dark";
  els.html.setAttribute("data-theme", next);
  localStorage.setItem(STORAGE.theme, next);
}

function onAutoRefreshChange() {
  localStorage.setItem(STORAGE.auto, els.autoRefresh.checked ? "1" : "0");
  els.intervalSelect.disabled = !els.autoRefresh.checked;
  if (els.autoRefresh.checked) {
    scheduleNext();
  } else {
    cancelScheduled();
    els.nextRefresh.textContent = "";
  }
}

function onIntervalChange() {
  const picked = Number(els.intervalSelect.value);
  if (INTERVALS.includes(picked)) refreshIntervalMs = picked;
  els.intervalSelect.value = String(refreshIntervalMs);
  localStorage.setItem(STORAGE.interval, String(refreshIntervalMs));
  // 切换档位后按新间隔重新计时；想立即更新可随时点「刷新」
  if (els.autoRefresh.checked) scheduleNext();
}

/* ---------- 初始化 ---------- */

function assertRefs() {
  // 防御：任何元素引用缺失都可能导致后续渲染静默异常，这里一次性拦截
  const missing = [];
  const visit = (obj, path) => {
    for (const [key, val] of Object.entries(obj)) {
      if (val && typeof val === "object") {
        visit(val, `${path}.${key}`);
      } else if (val == null && key !== "html") {
        missing.push(`${path}.${key}`);
      }
    }
  };
  visit(els, "els");
  if (missing.length) {
    setBanner(`页面结构异常：缺少元素 ${missing.join("、")} —— 请检查 index.html`);
    return false;
  }
  return true;
}

function init() {
  if (!assertRefs()) return;

  // 主题：URL 参数 > 本地存储 > 跟随系统
  const themeParam = THEME_PARAM === "dark" || THEME_PARAM === "light" ? THEME_PARAM : null;
  if (themeParam) {
    els.html.setAttribute("data-theme", themeParam);
  } else {
    const saved = localStorage.getItem(STORAGE.theme);
    if (saved === "light" || saved === "dark") els.html.setAttribute("data-theme", saved);
  }

  config = loadConfig();
  els.fKey.value = config.apiKey;
  els.fOrg.value = config.orgId;
  els.fProj.value = config.projId;
  els.configCard.open = !updateConfigState();

  els.autoRefresh.checked = localStorage.getItem(STORAGE.auto) !== "0";
  refreshIntervalMs = loadInterval();
  if (INTERVALS.includes(INTERVAL_PARAM)) refreshIntervalMs = INTERVAL_PARAM;
  els.intervalSelect.value = String(refreshIntervalMs);
  els.intervalSelect.disabled = !els.autoRefresh.checked;

  // 事件绑定
  els.themeToggle.addEventListener("click", onThemeToggle);
  els.configForm.addEventListener("submit", onSubmit);
  els.refreshBtn.addEventListener("click", () => refresh());
  els.autoRefresh.addEventListener("change", onAutoRefreshChange);
  els.intervalSelect.addEventListener("change", onIntervalChange);
  els.keyToggle.addEventListener("click", () => {
    const show = els.fKey.type === "password";
    els.fKey.type = show ? "text" : "password";
    els.keyToggle.setAttribute("aria-label", show ? "隐藏 API Key" : "显示 API Key");
  });

  setInterval(tick, 1000);

  if (DEMO) {
    els.demoBanner.hidden = false;
    try {
      render(parseQuota(demoBody()), Date.now());
    } catch (err) {
      handleRefreshError(err);
    }
    scheduleNext();
    return;
  }

  if (updateConfigState()) {
    refresh();
  } else {
    els.configCard.open = true;
    scheduleNext();
  }
}

init();
