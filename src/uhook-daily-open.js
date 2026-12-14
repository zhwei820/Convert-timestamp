// 每天定点在后台打开指定页面，拿到新凭据上报后再关掉。仅 Edge。
// 浏览器没开 / 机器睡眠会错过 alarm，所以每次 service worker 启动也补检一次「今天定点后开过没有」。
// storage 键沿用 <name>DailyLastOpen / <name>DailyTabId，改名会让当天重开一次。
const DAILY_OPEN_IS_EDGE = /\bEdg\//.test(navigator.userAgent);

function dailyOpenTime(now, hour, minute) {
    const d = new Date(now);
    d.setHours(hour, minute, 0, 0);
    return d;
}

function dailyOpenDateKey(d) {
    return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
}

async function dailyOpenMaybeOpen(job) {
    const now = new Date();
    if (now < dailyOpenTime(now, job.hour, job.minute)) return;
    const today = dailyOpenDateKey(now);
    const lastKey = job.name + "DailyLastOpen";
    const r = await chrome.storage.local.get(lastKey);
    if (r[lastKey] === today) return;
    await chrome.storage.local.set({ [lastKey]: today });
    const tab = await chrome.tabs.create({ url: job.url, active: false });
    await chrome.storage.session.set({ [job.name + "DailyTabId"]: tab.id });
}

async function dailyOpenIsOurs(name, tabId) {
    if (tabId == null) return false;
    const r = await chrome.storage.session.get(name + "DailyTabId");
    return r[name + "DailyTabId"] === tabId;
}

// 只关自己打开的那个标签，用户手动开的不动
async function dailyOpenCloseIfOurs(name, tabId) {
    if (!(await dailyOpenIsOurs(name, tabId))) return;
    await chrome.storage.session.remove(name + "DailyTabId");
    chrome.tabs.remove(tabId).catch(function () {});
}

function dailyOpenRegister(job) {
    const alarmName = job.name + "-daily-open";
    if (!DAILY_OPEN_IS_EDGE) {
        chrome.alarms.clear(alarmName);
        return;
    }
    const now = new Date();
    const next = dailyOpenTime(now, job.hour, job.minute);
    if (next <= now) next.setDate(next.getDate() + 1);
    chrome.alarms.create(alarmName, { when: next.getTime(), periodInMinutes: 24 * 60 });
    chrome.alarms.onAlarm.addListener(function (alarm) {
        if (alarm.name === alarmName) dailyOpenMaybeOpen(job);
    });
    dailyOpenMaybeOpen(job);
}

// uhook：uhook-token.js 从 localStorage 抓 token，经 vault-background.js 上报成功后关标签
function uhookDailyCloseIfOurs(sender) {
    return dailyOpenCloseIfOurs("uhook", sender && sender.tab && sender.tab.id);
}

dailyOpenRegister({ name: "uhook", url: "https://uhook-v2.matrixport.io/", hour: 9, minute: 15 });

// 知乎：登录态 cookie z_c0 是 HttpOnly，content script 读不到，只能在后台用 chrome.cookies 读。
// 上报的是请求 www.zhihu.com 时会带的整串 Cookie；没有 z_c0（未登录）不上报，标签也留着让人登录。
const ZHIHU_COOKIE_URL = "https://www.zhihu.com/";

async function zhihuCookieReport() {
    const cookies = await chrome.cookies.getAll({ url: ZHIHU_COOKIE_URL });
    if (!cookies.some(function (c) { return c.name === "z_c0"; })) return false;
    const header = cookies.map(function (c) { return c.name + "=" + c.value; }).join("; ");
    const s = await vaultSettings();
    if (!s.token) throw new Error("未配置密码库服务器 Token");
    const resp = await fetch(s.serverUrl + "/zhihu/cookie", {
        method: "POST",
        headers: { "X-Vault-Token": s.token, "Content-Type": "application/json" },
        body: JSON.stringify({ cookie: header }),
    });
    if (!resp.ok) throw new Error("知乎 cookie 上报失败 " + resp.status);
    return true;
}

function zhihuCookieReportLogged() {
    return zhihuCookieReport().catch(function (e) {
        console.warn("[zhihu-cookie]", e && e.message);
        return false;
    });
}

if (DAILY_OPEN_IS_EDGE) {
    // 平时登录 / 刷新登录态时也上报，不必等每天那一次
    chrome.cookies.onChanged.addListener(function (info) {
        if (!info.removed && info.cookie.name === "z_c0" && /(^|\.)zhihu\.com$/.test(info.cookie.domain)) {
            zhihuCookieReportLogged();
        }
    });
    chrome.tabs.onUpdated.addListener(async function (tabId, change) {
        if (change.status !== "complete" || !(await dailyOpenIsOurs("zhihu", tabId))) return;
        if (await zhihuCookieReportLogged()) dailyOpenCloseIfOurs("zhihu", tabId);
    });
}

dailyOpenRegister({ name: "zhihu", url: ZHIHU_COOKIE_URL, hour: 9, minute: 15 });
