/* ============================================================
   回归测试：解析逻辑（与 cc-switch parse_zhipu_token_tiers 用例对齐）
             + 自动刷新间隔档位行为

   运行：  node parser_tests.js
   依赖：  无（最小 DOM 桩加载 app.js：元素按 id 缓存、
           localStorage 用 Map 模拟、setTimeout 捕获延迟以断言）

   背景：智谱团队版额度接口无公开文档，字段形态可能调整；
   这些用例锁定解析契约。刷新档位用例锁定「切换档位 →
   按新间隔重排定时器并持久化」的行为。改 app.js 后请先跑一遍。
   ============================================================ */

const fs = require("fs");
const path = require("path");

function makeEl(id) {
  const el = {
    id, textContent: "", hidden: false, checked: false, value: "", type: "text",
    className: "", style: {}, attrs: {}, listeners: {},
    classList: { toggle() {}, remove() {}, add() {} },
    setAttribute(k, v) { el.attrs[k] = v; },
    getAttribute(k) { return k in el.attrs ? el.attrs[k] : null; },
    removeAttribute(k) { delete el.attrs[k]; },
    addEventListener(ev, fn) { (el.listeners[ev] ||= []).push(fn); },
  };
  return el;
}

// 桩环境：元素按 id 缓存（els.* 与测试共享同一实例）、localStorage 可写、
// setTimeout 记录延迟到 lastDelay 供断言
const elements = {};
global.document = {
  documentElement: makeEl("html"),
  getElementById: (id) => (elements[id] ||= makeEl(id)),
};
global.location = { search: "", hash: "" };
const store = new Map();
global.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
};
global.window = { matchMedia: () => ({ matches: false }) };
global.fetch = async () => { throw new Error("no fetch in tests"); };
global.setInterval = () => 0;
let lastDelay = null;
global.setTimeout = (fn, ms) => { lastDelay = ms; return 0; };
global.clearTimeout = () => {};

const src = fs.readFileSync(path.join(__dirname, "app.js"), "utf8");
// 剥掉 strict 头（避免 eval 独立作用域）与自动 init()
eval(src.replace(/^"use strict";\s*/, "").replace(/\ninit\(\);\s*$/, "\n"));

let failed = 0;
function check(name, cond) {
  console.log((cond ? "PASS" : "FAIL") + "  " + name);
  if (!cond) failed++;
}

// 1. unit=3 → 5小时，unit=6 → 每周（与数组顺序无关）
let r = parseLimits({ limits: [
  { type: "TOKENS_LIMIT", unit: 6, number: 7, percentage: 53.0, nextResetTime: 2_000_000_000_000 },
  { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 44.0, nextResetTime: 1_000_000_000_000 },
  { type: "TIME_LIMIT", percentage: 7.0 },
]});
check("unit classifies two windows", r.fiveHour?.pct === 44 && r.weekly?.pct === 53);

// 2. 老套餐只有一条 → 归 5 小时
r = parseLimits({ limits: [
  { type: "TOKENS_LIMIT", percentage: 2.0, nextResetTime: 1_774_967_594_803 },
]});
check("single tier falls back to fiveHour", r.fiveHour?.pct === 2 && r.weekly === null);

// 3. 5 小时桶 0% 无 reset + 每周桶带 reset → 不能按时间把周桶误标为 5 小时
r = parseLimits({ limits: [
  { type: "TOKENS_LIMIT", percentage: 25.0, nextResetTime: 2_000_000_000_000 },
  { type: "TOKENS_LIMIT", percentage: 0.0 },
]});
check("no-reset entry prefers fiveHour", r.fiveHour?.pct === 0 && r.weekly?.pct === 25);

// 4. 只有周桶带 unit → 缺 unit 的填 five_hour（不受 reset 顺序干扰）
r = parseLimits({ limits: [
  { type: "TOKENS_LIMIT", unit: 6, number: 7, percentage: 42.0, nextResetTime: 1_000_000_000_000 },
  { type: "TOKENS_LIMIT", percentage: 1.0, nextResetTime: 2_000_000_000_000 },
]});
check("explicit unit wins over reset order", r.fiveHour?.pct === 1 && r.weekly?.pct === 42);

// 5. type 大小写不敏感
r = parseLimits({ limits: [
  { type: "tokens_limit", unit: 3, percentage: 12.0 },
  { type: "Tokens_Limit", unit: 6, percentage: 34.0 },
]});
check("type case-insensitive", r.fiveHour?.pct === 12 && r.weekly?.pct === 34);

// 6. percentage 为字符串/ null → 不崩溃，按 0 处理
r = parseLimits({ limits: [
  { type: "TOKENS_LIMIT", unit: 3, percentage: "invalid", nextResetTime: 1 },
  { type: "TOKENS_LIMIT", unit: 6, percentage: null, nextResetTime: 2 },
]});
check("invalid percentage → 0", r.fiveHour?.pct === 0 && r.weekly?.pct === 0);

// 7. 周期末尾：周桶比 5 小时桶先重置（cc-switch issue #3036）→ unit 优先，不按时间排
r = parseLimits({ limits: [
  { type: "TOKENS_LIMIT", unit: 6, number: 7, percentage: 42.0, nextResetTime: 1_000_003_600_000 },
  { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 1.0, nextResetTime: 1_000_018_000_000 },
]});
check("weekly resetting sooner stays weekly", r.fiveHour?.pct === 1 && r.weekly?.pct === 42);

// 8. 多于两条 TOKENS_LIMIT → 只取前两条（防御）
r = parseLimits({ limits: [
  { type: "TOKENS_LIMIT", unit: 3, percentage: 1 },
  { type: "TOKENS_LIMIT", unit: 6, percentage: 2 },
  { type: "TOKENS_LIMIT", unit: 6, percentage: 3 },
]});
check("extra tiers dropped", r.fiveHour?.pct === 1 && r.weekly?.pct === 2);

// 9. CREDIT_LIMIT 也认
r = parseLimits({ limits: [ { type: "CREDIT_LIMIT", unit: 3, percentage: 9 } ]});
check("CREDIT_LIMIT accepted", r.fiveHour?.pct === 9);

// 10. 业务错误：无套餐识别
let threw = null;
try { parseQuota({ code: 500, msg: "当前用户不存在coding plan", success: false }); }
catch (e) { threw = e; }
check("no-plan recognized", threw?.message.includes("未开通 Coding Plan"));

// 11. 鉴权失败（实测形态：HTTP 200 + 响应体 code 401）
threw = null;
try { parseQuota({ code: 401, msg: "token expired or incorrect", success: false }); }
catch (e) { threw = e; }
check("in-body auth reject recognized", threw?.message.includes("鉴权失败"));

// 12. 严重度分级
check("severity bands", severity(69.9) === null && severity(70).label === "接近限额"
  && severity(90).label === "即将耗尽" && severity(100).label === "已耗尽");

// 13. 百分比格式化
check("fmtPct", fmtPct(23.4) === "23.4" && fmtPct(26) === "26" && fmtPct(103.74) === "103.7");

// 14. 刷新间隔档位：读取与校验
store.set("glmRefreshInterval", "600000");
check("loadInterval reads saved", loadInterval() === 600000);
store.set("glmRefreshInterval", "99000");
check("loadInterval rejects unknown", loadInterval() === 60000);
store.delete("glmRefreshInterval");
check("loadInterval default", loadInterval() === 60000);

// 15. 倒计时文案格式（档位超过 60 秒后按分秒显示）
check("fmtCountdown seconds", fmtCountdown(57_000) === "57 秒");
check("fmtCountdown mixed", fmtCountdown(4 * 60_000 + 32_000) === "4 分 32 秒");
check("fmtCountdown whole minute", fmtCountdown(29 * 60_000) === "29 分钟");
check("fmtCountdown clamps to 0", fmtCountdown(-5_000) === "0 秒");

// 16. 切换档位 → 按新间隔重排定时器并持久化
const el = (id) => elements[id];
el("autoRefresh").checked = true;
el("intervalSelect").value = "300000";
lastDelay = null;
onIntervalChange();
check("interval change reschedules", lastDelay === 300000);
check("interval persisted", store.get("glmRefreshInterval") === "300000");

// 17. 自动刷新关闭时切档位 → 不排定时器，但档位仍持久化
el("autoRefresh").checked = false;
el("intervalSelect").value = "1800000";
lastDelay = null;
onIntervalChange();
check("no timer when auto off", lastDelay === null);
check("interval persisted when off", store.get("glmRefreshInterval") === "1800000");

// 18. 非法档位值 → 回退当前档位
el("intervalSelect").value = "12345";
onIntervalChange();
check("invalid interval falls back", el("intervalSelect").value === "1800000");

// 19. 重新打开自动刷新 → 按当前档位排定时器
el("autoRefresh").checked = true;
lastDelay = null;
onAutoRefreshChange();
check("re-enable schedules current interval", lastDelay === 1800000);

console.log(failed ? `\n${failed} 个用例失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
