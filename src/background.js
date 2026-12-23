console.log("[background] service worker booting");

importScripts("utils.js", "sol-price-badge.js", "vault-background.js", "uhook-daily-open.js");

let titleId = "convert";
let zhihuShotId = "zhihu-answer-screenshot";

// 同一次右键只能出现一项：扩展有两项及以上时浏览器会把它们收进二级菜单。
// 选区菜单只在 selection 上下文出现，截图菜单不含 selection，两者不会同时出现。
// 转换结果直接显示在菜单标题里，选区不是时间时隐藏该项
// 只在安装 / 更新时创建：菜单会跨 service worker 重启保留，每次唤醒都重建会把刚更新的标题重置掉
chrome.runtime.onInstalled.addListener(function () {
    chrome.contextMenus.removeAll(function () {
        chrome.contextMenus.create({
            title: "转换时间戳",
            id: titleId,
            visible: false,
            contexts: ["selection"],
        });
        chrome.contextMenus.create({
            title: "截图这条回答",
            id: zhihuShotId,
            contexts: ["page", "link", "image"],
            documentUrlPatterns: ["*://www.zhihu.com/*"],
        });
    });
});

// 清掉已下线的翻译 / 朗读功能留下的配置（含明文 Key）
chrome.runtime.onInstalled.addListener(function () {
    chrome.storage.local.remove([
        "azureTranslatorKey", "azureTranslatorRegion",
        "azureSpeechKey", "azureSpeechRegion", "zhihuReadAloudEnabled",
    ]);
});

// 非时间文本（如英文单词）会转出 NaN / Invalid Date
function convertSelection(text, callback) {
    chrome.storage.local.get(["timestampJudgeType"], function (res) {
        const judgeType = (res && res.timestampJudgeType) || "3";
        const convertStr = String(convert(text, judgeType));
        const valid = !!convertStr.trim() && !/NaN|Invalid Date/.test(convertStr);
        callback(valid ? convertStr : null);
    });
}

if (chrome.contextMenus && chrome.contextMenus.onClicked) {
    chrome.contextMenus.onClicked.addListener(function (info, tab) {
        if (info.menuItemId === zhihuShotId) {
            captureZhihuAnswer(tab);
            return;
        }
        if (info.menuItemId !== titleId) return;
        convertSelection(info.selectionText, function (convertStr) {
            if (convertStr === null) return;
            // service worker 没有 localStorage 也没有 alert，转换结果存到 chrome.storage 供 popup 读取
            chrome.storage.local.set({ selectText: convertStr });
        });
    });
}

function openHtmlPreview(html, sender, sendResponse) {
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    chrome.storage.session.set({ ["htmlPreview:" + id]: html }).then(function () {
        return chrome.tabs.update(sender.tab.id, { url: chrome.runtime.getURL("src/html-preview.html#" + id) });
    }).then(function () {
        sendResponse({ ok: true });
    }, function (e) {
        sendResponse({ ok: false, error: String(e && e.message || e) });
    });
}

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    // 密码库消息带明文密码，由 vault-background.js 处理，不能进日志
    if (isVaultMessage(message)) return;
    if (message && typeof message === "object" && message.type === "html-preview-open") {
        openHtmlPreview(message.html, sender, sendResponse);
        return true;
    }
    console.log("[background] onMessage received:", message);
    if (message && typeof message === "object" && message.type === "gitlab-pipeline-finished") {
        try {
            handleGitlabPipelineFinished(message, sender);
        } catch (e) {
            console.error("[background] handleGitlabPipelineFinished threw:", e);
        }
        return;
    }
    if (message && typeof message === "object" && message.type === "gmail-new-mail") {
        try {
            handleGmailNewMail(message, sender);
        } catch (e) {
            console.error("[background] handleGmailNewMail threw:", e);
        }
        return;
    }
    // 空串是普通点击，此时菜单本就不显示，不动它
    if (typeof message !== "string" || !message.trim()) return;
    try {
        convertSelection(message, function (convertStr) {
            chrome.contextMenus.update(titleId, convertStr === null
                ? { visible: false }
                : { visible: true, title: convertStr + " " });
        });
    } catch (e) {
        console.error("[background] context menu update threw:", e);
    }
});

// captureVisibleTab 只能截视口。captureBeyondViewport 在有界面的浏览器里不重绘视口外区域，
// 截出来是当前视口的重复平铺；所以先用设备模拟把视口拉高到答案高度，让整条回答落在视口内再截
function captureZhihuAnswer(tab) {
    if (!tab || tab.id === undefined || tab.id < 0) return;
    const target = { tabId: tab.id };
    const send = function (msg) {
        return chrome.tabs.sendMessage(tab.id, msg, { frameId: 0 }).then(function (res) {
            if (res && res.error) throw new Error(res.error);
            return res;
        });
    };
    const cdp = function (method, params) {
        return chrome.debugger.sendCommand(target, method, params || {});
    };
    let attached = false;
    let prep = null;
    chrome.tabs.sendMessage(tab.id, { type: "zhihu-shot-prepare" }, { frameId: 0 })
        .catch(function () {
            throw new Error("页面脚本未就绪，请刷新知乎页面后重试");
        })
        .then(function (res) {
            if (res.error) throw new Error(res.error);
            prep = res;
            return chrome.debugger.attach(target, "1.3");
        })
        .then(function () {
            attached = true;
            return cdp("Emulation.setDeviceMetricsOverride", {
                width: prep.width,
                height: Math.max(prep.height, 1),
                deviceScaleFactor: ZHIHU_SHOT_DPR,
                mobile: false,
            });
        })
        .then(function () {
            return send({ type: "zhihu-shot-measure" });
        })
        .then(function (rect) {
            rect.scale = Math.min(1, ZHIHU_SHOT_MAX_DEVICE_PX / (rect.height * ZHIHU_SHOT_DPR));
            return cdp("Page.captureScreenshot", { format: "png", clip: rect });
        })
        .then(function (res) {
            return { type: "zhihu-shot-result", dataUrl: "data:image/png;base64," + res.data, name: prep.name };
        })
        .catch(function (e) {
            console.error("[background] zhihu screenshot failed:", e);
            return { type: "zhihu-shot-result", error: "截图失败: " + (e && e.message) };
        })
        .then(function (result) {
            const cleanup = attached
                ? cdp("Emulation.clearDeviceMetricsOverride")
                    .catch(function () {})
                    .then(function () { return chrome.debugger.detach(target); })
                    .catch(function () {})
                : Promise.resolve();
            return cleanup.then(function () {
                return chrome.tabs.sendMessage(tab.id, result, { frameId: 0 });
            });
        })
        .catch(function (e) {
            console.warn("[background] zhihu screenshot result not delivered:", e);
        });
}

// GPU 纹理上限约 16384 设备像素，超出时截图下半截空白或重复
const ZHIHU_SHOT_MAX_DEVICE_PX = 16000;
// 430 CSS px 宽 × 3 ≈ 1290 px，与主流手机屏宽一致
const ZHIHU_SHOT_DPR = 3;

const STATUS_LABEL = {
    success: "成功",
    passed: "成功",
    failed: "失败",
    canceled: "已取消",
    cancelled: "已取消",
    skipped: "已跳过",
    manual: "等待手动操作",
};

const STATUS_EMOJI = {
    success: "✅",
    passed: "✅",
    failed: "❌",
    canceled: "⏹",
    cancelled: "⏹",
    skipped: "⤼",
    manual: "✋",
};

function handleGitlabPipelineFinished(message, sender) {
    console.log("[background] handleGitlabPipelineFinished:", message);

    const status = String(message.toStatus || "").toLowerCase();
    const label = STATUS_LABEL[status] || status;
    const emoji = STATUS_EMOJI[status] || "ℹ";
    const host = message.host || (sender && sender.url ? new URL(sender.url).host : "GitLab");
    const url = message.url || (sender && sender.url) || "";
    const pageTitle = message.pageTitle || "";

    const notificationId = "gitlab-pipeline-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
    const title = emoji + " GitLab Pipeline " + label;
    const body = (pageTitle ? pageTitle + "\n" : "") + host + "\n" + url;

    if (url) {
        chrome.storage.local.get(["gitlabNotificationUrls"], function (result) {
            const map = (result && result.gitlabNotificationUrls) || {};
            map[notificationId] = url;
            const keys = Object.keys(map);
            if (keys.length > 50) {
                keys.sort();
                for (let i = 0; i < keys.length - 50; i++) delete map[keys[i]];
            }
            chrome.storage.local.set({ gitlabNotificationUrls: map });
        });
    }

    if (!chrome.notifications) {
        console.error("[background] chrome.notifications is undefined — 'notifications' permission missing?");
        return;
    }

    chrome.notifications.create(
        notificationId,
        {
            type: "basic",
            iconUrl: chrome.runtime.getURL("img/WechatIMG750.jpg"),
            title: title,
            message: body,
            priority: 2,
            requireInteraction: true,
        },
        function (createdId) {
            if (chrome.runtime.lastError) {
                console.error(
                    "[background] notifications.create failed:",
                    chrome.runtime.lastError.message,
                    "— try checking macOS System Settings → Notifications → Google Chrome, and check the icon path is reachable"
                );
            } else {
                console.log("[background] notification created:", createdId);
            }
        }
    );
}

chrome.notifications.onClicked.addListener(function (notificationId) {
    if (notificationId.indexOf("gitlab-pipeline-") === 0) {
        chrome.storage.local.get(["gitlabNotificationUrls"], function (result) {
            const map = (result && result.gitlabNotificationUrls) || {};
            const url = map[notificationId];
            if (url) {
                chrome.tabs.create({ url: url });
                delete map[notificationId];
                chrome.storage.local.set({ gitlabNotificationUrls: map });
            }
            chrome.notifications.clear(notificationId);
        });
        return;
    }
    if (notificationId.indexOf("gmail-new-mail-") === 0) {
        chrome.storage.local.get(["gmailNotificationUrls"], function (result) {
            const map = (result && result.gmailNotificationUrls) || {};
            const url = map[notificationId];
            if (url) {
                chrome.tabs.create({ url: url });
                delete map[notificationId];
                chrome.storage.local.set({ gmailNotificationUrls: map });
            }
            chrome.notifications.clear(notificationId);
        });
        return;
    }
});

function handleGmailNewMail(message, sender) {
    console.log("[background] handleGmailNewMail:", message);

    const delta = Number(message.delta) || 1;
    const totalUnread = Number(message.totalUnread) || 0;
    const host = message.host || (sender && sender.url ? new URL(sender.url).host : "mail.google.com");
    const url = message.url || (sender && sender.url) || "https://mail.google.com/mail/";
    const mailSender = (message.sender || "").trim();
    const subject = (message.subject || "").trim();

    const notificationId = "gmail-new-mail-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
    const title = "📧 Gmail 新邮件" + (delta > 1 ? "(" + delta + " 封)" : "");
    // 优先展示发件人 / 主题；抓不到就退化为未读总数
    let body;
    if (mailSender || subject) {
        body =
            (mailSender ? "发件人: " + mailSender + "\n" : "") +
            (subject ? "主题: " + subject + "\n" : "") +
            "未读总数: " + totalUnread;
    } else {
        body = "未读总数: " + totalUnread + "\n" + host;
    }

    if (url) {
        chrome.storage.local.get(["gmailNotificationUrls"], function (result) {
            const map = (result && result.gmailNotificationUrls) || {};
            map[notificationId] = url;
            const keys = Object.keys(map);
            if (keys.length > 50) {
                keys.sort();
                for (let i = 0; i < keys.length - 50; i++) delete map[keys[i]];
            }
            chrome.storage.local.set({ gmailNotificationUrls: map });
        });
    }

    if (!chrome.notifications) {
        console.error("[background] chrome.notifications is undefined — 'notifications' permission missing?");
        return;
    }

    chrome.notifications.create(
        notificationId,
        {
            type: "basic",
            iconUrl: chrome.runtime.getURL("img/WechatIMG750.jpg"),
            title: title,
            message: body,
            priority: 2,
            requireInteraction: false,
        },
        function (createdId) {
            if (chrome.runtime.lastError) {
                console.error(
                    "[background] gmail notifications.create failed:",
                    chrome.runtime.lastError.message
                );
            } else {
                console.log("[background] gmail notification created:", createdId);
            }
        }
    );
}