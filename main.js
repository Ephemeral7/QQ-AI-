const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const localtunnel = require("localtunnel");
const chat = require("./services/ai");
const recognizeImage = require("./services/vision");
const { extractFacts, extractReminders } = require("./services/memory");
const scheduler = require("./services/scheduler");
const games = require("./services/games");
const story = require("./services/story");
function getPersonas() {
    delete require.cache[require.resolve("./config")];
    return require("./config").PERSONAS;
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// 当前外网地址（隧道连接后更新）
let currentTunnelUrl = "";

// 网页聊天入口
app.get("/chat", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "chat.html"));
});

// 外网地址查询
app.get("/tunnel-url", (req, res) => {
    res.json({ url: currentTunnelUrl || null });
});

// 日志查看页面
app.get("/logs", (req, res) => {
    try {
        const raw = fs.readFileSync("debug.log", "utf-8");
        const lines = raw.split("\n").filter(l => l.trim());
        const recent = lines.slice(-100);
        const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Bot Logs</title>
<style>body{font-family:monospace;background:#1a1a2e;color:#e0e0e0;padding:20px;font-size:13px;line-height:1.6}
.msg{color:#f0c040}.ai{color:#4fc3f7}.sys{color:#81c784}.cg{color:#ff8a65}</style></head><body>
<h2>QQ Bot — 最近日志</h2>
${recent.map(l => {
    let cls = "";
    if (l.includes("AI(")) cls = "ai";
    else if (l.includes("消息:")) cls = "msg";
    else if (l.includes("CG") || l.includes("[scheduler]")) cls = "cg";
    else cls = "sys";
    return `<div class="${cls}">${l.replace(/</g,"&lt;").replace(/>/g,"&gt;")}</div>`;
}).join("\n")}
<p style="margin-top:20px;color:#888">显示最近${recent.length}条 | 刷新页面更新 | <a href="/logs" style="color:#4fc3f7">刷新</a></p>
</body></html>`;
        res.set("Content-Type", "text/html; charset=utf-8");
        res.send(html);
    } catch (e) {
        res.send("读取日志失败");
    }
});

const NAPCAT_API = "http://127.0.0.1:3001";

// 对话记忆，每个用户/群保留最近10条
const historyMap = new Map();
const MAX_HISTORY = 10;

// 每个人设的回复字数上限（硬截断）
const MAX_LENGTH = [30, 25, 10, 20, 25, 15];

// 每个用户/群的当前人设（默认人设1：转接员）
const personaMap = new Map();

// 每个人设的固定密码（从文件加载，人设1免密）
const PERSONA_PWD_FILE = "passwords.json";
let personaPasswords = {};
try {
    if (fs.existsSync(PERSONA_PWD_FILE)) {
        personaPasswords = JSON.parse(fs.readFileSync(PERSONA_PWD_FILE, "utf-8"));
    }
} catch (e) {
    log("读取密码文件失败");
}

// 专属称呼：用户指定的昵称
const NICKNAME_FILE = "nicknames.json";
let nicknameMap = new Map();
try {
    if (fs.existsSync(NICKNAME_FILE)) {
        const data = JSON.parse(fs.readFileSync(NICKNAME_FILE, "utf-8"));
        nicknameMap = new Map(Object.entries(data));
    }
} catch (e) {
    log("读取称呼文件失败");
}
function saveNicknames() {
    const obj = Object.fromEntries(nicknameMap);
    fs.writeFileSync(NICKNAME_FILE, JSON.stringify(obj, null, 2), "utf-8");
}

// 长期记忆：每个用户/群的已知信息
const MEMORY_FILE = "user_memories.json";
let memoryMap = new Map();
try {
    if (fs.existsSync(MEMORY_FILE)) {
        const data = JSON.parse(fs.readFileSync(MEMORY_FILE, "utf-8"));
        memoryMap = new Map(Object.entries(data));
    }
} catch (e) {
    log("读取记忆文件失败");
}
function saveMemories() {
    const obj = Object.fromEntries(memoryMap);
    fs.writeFileSync(MEMORY_FILE, JSON.stringify(obj, null, 2), "utf-8");
}

// 每个用户/群的最后互动时间（用于非活跃检测）
const lastInteractionMap = new Map();

// 各人设主动消息倒计时（随机2-5小时，转接员除外）
const nextProactiveMap = new Map();
function resetProactiveTimer(chatId) {
    const delay = 120 + Math.random() * 180
    const sendTime = new Date(Date.now() + delay * 60000);
    const timeStr = `${sendTime.getHours()}点${String(sendTime.getMinutes()).padStart(2, "0")}分`;
    nextProactiveMap.set(chatId, Date.now() + delay * 60000);
    log(`[${chatId}] 主动消息倒计时: ${Math.round(delay)}分钟后 (预计 ${timeStr} 发送)`);
}

// 消息计数：每N条触发一次记忆提取
const msgCountMap = new Map();
const MEMORY_INTERVAL = 10;

// 动态提醒：AI从聊天中提取的时间安排
const REMINDER_FILE = "pending_reminders.json";
function loadPendingReminders() {
    try {
        if (fs.existsSync(REMINDER_FILE)) return JSON.parse(fs.readFileSync(REMINDER_FILE, "utf-8"));
    } catch (e) {}
    return [];
}
function savePendingReminders(data) {
    fs.writeFileSync(REMINDER_FILE, JSON.stringify(data, null, 2), "utf-8");
}

function log(...args) {
    const line = args.join(" ") + "\n";
    fs.appendFileSync("debug.log", line);
    console.log(...args);
}

// 根据文字长度计算下一条消息的延迟（ms），让用户有时间读完
function getMsgDelay(text) {
    const len = (text || "").length;
    return Math.min(800 + len * 80, 6000);
}

function getMessage(reqBody) {
    if (reqBody.raw_message) return reqBody.raw_message;
    if (typeof reqBody.message === "string") return reqBody.message;
    if (Array.isArray(reqBody.message)) {
        return reqBody.message.map(s => s.data?.text || "").join("");
    }
    return "";
}

function getImageUrl(reqBody) {
    if (Array.isArray(reqBody.message)) {
        for (const seg of reqBody.message) {
            if (seg.type === "image" && seg.data?.url) return seg.data.url;
        }
    }
    return "";
}

function getChatId(reqBody) {
    if (reqBody.message_type === "group") return "group_" + reqBody.group_id;
    return "user_" + reqBody.user_id;
}

async function sendReply(reqBody, text) {
    console.log(`  >>> ${text}`);
    const msg = { message: text };
    if (reqBody.message_type === "group") {
        msg.group_id = reqBody.group_id;
        await axios.post(`${NAPCAT_API}/send_group_msg`, msg);
    } else {
        msg.user_id = reqBody.user_id;
        await axios.post(`${NAPCAT_API}/send_private_msg`, msg);
    }
}

app.post("/qq", async (req, res) => {
    let message = getMessage(req.body);
    const imageUrl = getImageUrl(req.body);

    // 识图：下载图片 → V3 识别 → 描述存入上下文
    let imageDesc = "";
    if (imageUrl) {
        imageDesc = await recognizeImage(imageUrl);
        log(`[识图] ${imageDesc}`);
    }

    // 图片识别失败
    if (imageUrl && !imageDesc && !message) {
        await sendReply(req.body, "图片看不清，换一张试试？");
        return res.json({});
    }

    // 纯图片无文字：把识别描述当用户消息，走人设AI回复
    if (imageDesc && !message) {
        message = `刚才有人给你发了一张图片，图片内容是：${imageDesc}。请用你的人设风格回应一下这张图。`;
    }

    // 有图也有文字：把描述附在用户消息里
    if (imageDesc && message) {
        message = `${message}\n[用户同时发了一张图片：${imageDesc}]`;
    }

    if (!message) return res.json({ reply: "" });

    const chatId = getChatId(req.body);
    const personaIdx = personaMap.get(chatId) ?? 0;
    lastInteractionMap.set(chatId, Date.now());
    log(`[${chatId}] 消息: "${message}" | 当前人设: ${personaIdx + 1}`);

    // 清空记忆指令
    if (message.trim() === "清空记忆") {
        historyMap.delete(chatId);
        await sendReply(req.body, "已清空。");
        return res.json({ reply: "已清空。" });
    }

    // 查看当前人设
    if (message.trim() === "当前人设") {
        const names = ["人设1（转接员）", "人设2（江枫）", "人设3（哥哥）", "人设4（夏鸣星）", "人设5（陆辰）", "人设6（小乖）"];
        const name = names[personaIdx] || "未知人设";
        await sendReply(req.body, `当前：${name}`);
        return res.json({});
    }

    // 切换人设指令
    const names = ["人设1（转接员）", "人设2（江枫）", "人设3（哥哥）", "人设4（夏鸣星）", "人设5（陆辰）", "人设6（小乖）"];
    const trimmed = message.trim();

    // 人设1（转接员）：免密码，直接切换
    if (trimmed === "人设1" || trimmed === "切换人设1" || trimmed.includes("切换人设1")) {
        personaMap.set(chatId, 0);
        historyMap.delete(chatId);
        if (story.isInStory(chatId)) story.exitStory(chatId);
        log(`[${chatId}] 切换至人设1（转接员）`);
        await sendReply(req.body, "已切换至人设1（转接员）。");
        return res.json({});
    }

    // 人设2-6：需密码（支持"人设"和"人格"两种写法）
    const switchMatch = trimmed.match(/^(?:切换)?(?:人设|人格)([2-6])\s+(\d{6})$/);
    if (switchMatch) {
        const targetNum = switchMatch[1];
        const targetIdx = parseInt(targetNum) - 1;
        const inputPwd = switchMatch[2];

        if (personaPasswords[targetNum] !== inputPwd) {
            await sendReply(req.body, "密码错误。");
            return res.json({});
        }

        personaMap.set(chatId, targetIdx);
        historyMap.delete(chatId);
        if (targetIdx !== 1 && story.isInStory(chatId)) story.exitStory(chatId);
        log(`[${chatId}] 切换至${names[targetIdx]}`);
        await sendReply(req.body, `已切换至${names[targetIdx]}。`);
        return res.json({});
    }

    // 人设2-6 无密码或格式错误
    if (/^(?:切换)?(?:人设|人格)[2-6]$/.test(trimmed)) {
        await sendReply(req.body, "请带上6位数字密码。格式：切换人设X XXXXXX");
        return res.json({});
    }

    // 剧情模式模式（仅限江枫 - 人设2）
    if (message.trim() === "剧情模式") {
        if (personaIdx !== 1) {
            await sendReply(req.body, "剧情模式仅限人设2（江枫）使用。请先切换到江枫再试。");
            return res.json({});
        }
        if (games.isGameActive(chatId)) {
            await sendReply(req.body, "请先退出当前游戏再开始剧情。发送 退出游戏 结束。");
            return res.json({});
        }
        const prog = story.startStory(chatId);
        if (!prog) {
            await sendReply(req.body, "剧情加载失败，请稍后再试。");
            return res.json({});
        }
        if (prog.chapter === -1) {
            await sendReply(req.body, "你已完成《自由之外》全部十章剧情。解锁称号「归处」。");
            story.exitStory(chatId);
            return res.json({});
        }
        // 新人引导：第1章且尚未完成过任何章节（列出帮助标题，等待用户确认）
        if (prog.chapter === 1 && prog.summaries.length === 0) {
            await sendReply(req.body, "════ 欢迎进入《自由之外》 ════\n\n回复关键词查看详情：\n身份 — 你和江枫是谁\n机制 — 选择与好感度\n章节 — 存档与进度\n指令 — 常用命令\n\n回复「开始」直接进入剧情");
            return res.json({});
        }

        await sendReply(req.body, "已进入剧情模式 —《自由之外》第" + prog.chapter + "章");
        await new Promise(r => setTimeout(r, 500));
        const ctx = story.getStoryContext(chatId);
        const reply = await chat(
            [{ role: "user", content: "开启剧情模式，请用江枫的人设进入当前章节。" }],
            ctx
        );
        // 解析元数据
        const cMeta = story.parseChoiceMetadata(reply);
        if (cMeta) story.storeChoiceMeta(chatId, cMeta);
        const cgMatch = reply.match(/\[CG:([^\]]+)\]/g);
        if (cgMatch) {
            for (const tag of cgMatch) {
                const cgName = tag.replace(/\[CG:/, "").replace(/\]/, "");
                if (story.unlockCG(chatId, cgName)) {
                    log("[" + chatId + "] CG解锁: " + cgName);
                    await new Promise(r => setTimeout(r, 300));
                    await sendReply(req.body, "CG「" + cgName + "」已解锁");
                }
            }
        }
        // 动态好感度调整（AI根据用户言行自动加减）
        const affDelta = story.parseAffectionDelta(reply);
        if (affDelta !== null) {
            story.adjustAffection(chatId, affDelta);
            log("[" + chatId + "] 好感度" + (affDelta > 0 ? "+" : "") + affDelta + " (当前:" + story.getAffection(chatId) + ")");
            if (story.getAffectionNotify(chatId)) {
                await sendReply(req.body, "好感度" + (affDelta > 0 ? "+" : "") + affDelta + "（当前" + story.getAffection(chatId) + "）");
            }
        }
        const clean = story.cleanReply(reply);
        await new Promise(r => setTimeout(r, 2000 + Math.random() * 3000));
        // 先提取选项区，避免选项内的（）被误拆为动作
        const choiceBlockMatch = clean.match(/-----\n([\s\S]*?)\n-----/);
        let body = clean;
        let choiceText = "";
        if (choiceBlockMatch) {
            choiceText = choiceBlockMatch[1];
            body = clean.replace(/-----\n[\s\S]*?\n-----\n?/, "").trim();
        }

        // 拆分动作和对话（选项在后面单独处理）
        const segments = body.split(/(（[^）]*）)/g).filter(s => s.trim());
        if (segments.length > 1) {
            for (const seg of segments) {
                if (/^（[^）]*）$/.test(seg.trim())) {
                    const inner = seg.trim().replace(/^（/, "").replace(/）$/, "");
                    const parts = inner.split(/[，。]/g).filter(s => s.trim());
                    for (let i = 0; i < parts.length; i++) {
                        await sendReply(req.body, "【" + parts[i].trim() + "】");
                        const delay = getMsgDelay(parts[i].trim()) + (i === parts.length - 1 ? 1500 : 0);
                        await new Promise(r => setTimeout(r, delay));
                    }
                } else {
                    const parts = seg.trim().split(/[，。]/g).filter(s => s.trim());
                    for (let i = 0; i < parts.length; i++) {
                        await sendReply(req.body, parts[i].trim());
                        const delay = getMsgDelay(parts[i].trim()) + (i === parts.length - 1 ? 1500 : 0);
                        await new Promise(r => setTimeout(r, delay));
                    }
                }
            }
        } else if (body) {
            await sendReply(req.body, body);
        }

        // 选项在正文处理完后单独发送
        if (choiceText) {
            await new Promise(r => setTimeout(r, 2000));
            await sendReply(req.body, "—— 做出你的选择 ——");
            await new Promise(r => setTimeout(r, 1000));
            const choiceLines = choiceText.split("\n").map(s => s.trim()).filter(s => /^[A-D][.。]\s/.test(s));
            for (const c of choiceLines) {
                await sendReply(req.body, c);
                await new Promise(r => setTimeout(r, getMsgDelay(c)));
            }
        }
        story.incrementRound(chatId);
        story.checkStageAdvance(reply, chatId);
        return res.json({});
    }

    if (message.trim() === "退出剧情") {
        if (story.isInStory(chatId)) {
            story.exitStory(chatId);
            historyMap.delete(chatId);
            await sendReply(req.body, "已退出剧情模式，回到日常聊天。进度已保存，下次发送 剧情模式 继续。");
        } else {
            await sendReply(req.body, "你当前不在剧情模式中。");
        }
        return res.json({});
    }

    // 重开剧情（清除进度，下次剧情模式从头开始）
    if (message.trim() === "重开剧情") {
        story.resetStory(chatId);
        historyMap.delete(chatId);
        await sendReply(req.body, "════ 欢迎进入《自由之外》 ════\n\n回复关键词查看详情：\n身份 — 你和江枫是谁\n机制 — 选择与好感度\n章节 — 存档与进度\n指令 — 常用命令\n\n回复「开始」直接进入剧情");
        return res.json({});
    }

    // 玩法说明（剧情模式中查看介绍菜单）
    if (message.trim() === "玩法" && story.isInStory(chatId)) {
        await sendReply(req.body, "—— 了解《自由之外》 ——\n\n身份 — 你和江枫是谁\n机制 — 选择、好感度、结局\n章节 — 存档与进度\n指令 — 常用命令\n\n回复对应关键词查看详情");
        return res.json({});
    }

    // 身份介绍（剧情模式中）
    if (message.trim() === "身份" && story.isInStory(chatId)) {
        await sendReply(req.body, "—— 你是谁 ——\n独居城市的上班族，加班到深夜是常态。日子按部就班地过，偶尔也会想——会不会有一天，有什么不一样的事发生。");
        await new Promise(r => setTimeout(r, 1500));
        await sendReply(req.body, "—— 他是谁 ——\n江枫。长江的江，枫叶的枫。\n骑一辆旧摩托，话不多，每句都刚好到点上。看起来散漫又张扬，像谁都管不住的风——但他会把热可可推到你那边，会在你生病时打来电话，会在你生日那天早上等在楼下。\n别人觉得他难接近，但他对你是例外。\n他不说喜欢，他做。");
        return res.json({});
    }

    // 机制说明（剧情模式中）
    if (message.trim() === "机制" && story.isInStory(chatId)) {
        await sendReply(req.body, "—— 选择系统 ——\n对话中出现 A/B/C/D 选项时，回复一个字母做出选择。每个决定都会影响江枫对你的态度。\n\n—— 好感度 ——\n0-100，分五个阶段：\n冷淡(0-20) → 戒备(21-40) → 在意(41-60) → 挂念(61-80) → 认定(81-100)\n好感度影响对话亲密度和最终结局。\n\n—— 多结局 ——\n终章根据好感度判定三种不同结局。你的每一个选择都在改变故事的走向。");
        return res.json({});
    }

    // 章节信息（剧情模式中）
    if (message.trim() === "章节" && story.isInStory(chatId)) {
        await sendReply(req.body, "—— 剧情进度 ——\n每章完成自动存档，退出重进不丢进度。\n发送「剧情回想」可重温已完成的章节。\n发送「好感度」查看当前状态和结局路线。");
        return res.json({});
    }

    // 指令列表（剧情模式中）
    if (message.trim() === "指令" && story.isInStory(chatId)) {
        await sendReply(req.body, "—— 常用指令 ——\n\n好感度 — 查看数值和阶段\n剧情回想 — 重温已完成章节\n退出剧情 — 回到日常，自动存档\n重开剧情 — 清除进度重来\n好感播报 — 开关好感变化提示\n玩法 — 查看此帮助菜单");
        return res.json({});
    }

    // 好感播报开关（切换好感度变化通知）
    if (message.trim() === "好感播报") {
        if (!story.isInStory(chatId)) {
            await sendReply(req.body, "你当前不在剧情模式中。");
            return res.json({});
        }
        const current = story.getAffectionNotify(chatId);
        story.setAffectionNotify(chatId, !current);
        await sendReply(req.body, "好感播报已" + (!current ? "开启" : "关闭") + "。");
        return res.json({});
    }

    // 好感度查询（剧情模式中）
    if (message.trim() === "好感度" && story.isInStory(chatId)) {
        const aff = story.getAffection(chatId);
        const stage = story.getAffectionStage(chatId);
        const cgs = story.getUnlockedCGs(chatId);
        const titles = story.getUnlockedTitles(chatId);
        const ending = story.getEndingType(chatId);
        let reply = "当前好感度：" + aff + "/100 — " + stage.name + "\n";
        reply += stage.desc + "\n";
        if (cgs.length > 0) reply += "已解锁CG：" + cgs.join("、") + "\n";
        if (titles.length > 0) reply += "已解锁称号：" + titles.join("、") + "\n";
        reply += "当前结局路线：" + ending;
        await sendReply(req.body, reply);
        return res.json({});
    }

    // 剧情回想（剧情模式中）
    if (message.trim() === "剧情回想" && story.isInStory(chatId)) {
        const ctx = story.getRecallContext(chatId);
        if (ctx) {
            await sendReply(req.body, ctx);
        } else {
            await sendReply(req.body, "暂无回想数据。");
        }
        return res.json({});
    }

    // 剧情模式选择处理：用户回复单个字母A/B/C/D
    if (story.isInStory(chatId) && /^[A-Da-d]$/.test(trimmed)) {
        const choice = trimmed.toUpperCase();
        const delta = story.applyChoice(chatId, choice);
        if (delta !== 0) {
            log("[" + chatId + "] 选择" + choice + " 好感度" + (delta > 0 ? "+" : "") + delta + " (当前:" + story.getAffection(chatId) + ")");
            if (story.getAffectionNotify(chatId)) {
                await sendReply(req.body, "好感度" + (delta > 0 ? "+" : "") + delta + "（当前" + story.getAffection(chatId) + "）");
            }
            message = "[用户选择了选项" + choice + "]";
        }
        // delta==0 表示没有待处理的选择或选项无效，继续当普通消息处理
    }

    // 游戏指令拦截（非AI部分：猜数字、退出、列表等）
    const gameResult = games.handleGameCommand(chatId, message);
    if (gameResult.skipAI) {
        await sendReply(req.body, gameResult.reply);
        return res.json({});
    }

    // 检测专属称呼
    const nicknameMatch = message.match(/(?:以后|可以|就|请|那)?叫我([一-龥a-zA-Z0-9]{1,8})(?:就好|吧|啦|哈|哦|呀|了|啊)?/);
    if (nicknameMatch) {
        const nick = nicknameMatch[1].trim();
        if (nick && !/^[你我他她它哪个怎么什么谁]$/.test(nick)) {
            nicknameMap.set(chatId, nick);
            saveNicknames();
            log(`[${chatId}] 称呼设置: ${nick}`);
        }
    }
    if (/不要叫我|别叫我|去掉称呼|清除称呼/.test(message)) {
        if (nicknameMap.has(chatId)) {
            nicknameMap.delete(chatId);
            saveNicknames();
            log(`[${chatId}] 称呼已清除`);
        }
    }

    // 聊天回顾
    if (message.trim() === "聊天回顾" || message.trim() === "我之前说过什么") {
        const facts = memoryMap.get(chatId) || "";
        if (!facts || facts === "无") {
            await sendReply(req.body, "暂时还没有关于你的记忆，多聊聊天吧。");
        } else {
            const personaPrompt = getPersonas()[personaIdx];
            const summary = await chat(
                [{ role: "user", content: `以下是关于用户的信息：${facts}\n请用你的人设风格自然地总结你对用户的了解，简短一点，不要编造不存在的事。` }],
                personaPrompt
            );
            await sendReply(req.body, summary);
        }
        return res.json({});
    }

    // 剧情模式首次进入：等待用户说确认类词汇后才开场
    if (story.isPendingIntro(chatId) && personaIdx === 1) {
        const confirmWords = /^(开始|进入|确认|好|好的|嗯|可以|来吧|开始吧|进入剧情|出发|走|行|ok|OK|Ok|1|是|是的|对|没错|当然|好呀|好啊|来吧来吧|搞起|冲|开冲|gogogo|来了|我来也|准备|准备好了|我准备好了|快开始|赶紧|赶紧的|速度|速度速度|开|启程|走起|走你)$/;
        if (!confirmWords.test(trimmed)) {
            await sendReply(req.body, "准备好开始了吗？\n回复「好」「开始」或「进入」来开启剧情。\n回复「玩法」查看身份和玩法介绍。");
            return res.json({});
        }
        await sendReply(req.body, "现在，深呼吸。");
        await new Promise(r => setTimeout(r, 1500));
        await sendReply(req.body, "雨夜，便利店门口，你站在屋檐下等雨停。");
        await new Promise(r => setTimeout(r, 1200));
        await sendReply(req.body, "摩托车的引擎声由远到近，在你面前熄了火。");
        await new Promise(r => setTimeout(r, 1200));
        await sendReply(req.body, "靠在车上的男人看了你一眼。\n故事，从这一刻开始。");
        await new Promise(r => setTimeout(r, 1500));
        await sendReply(req.body, "已进入剧情模式 — 第1章");
        await new Promise(r => setTimeout(r, 500));
    }

    // 获取当前人设（每次动态读取，修改即时生效）
    let systemPrompt;

    // 剧情模式：使用剧情上下文（仅限江枫）
    if (story.isInStory(chatId) && personaIdx === 1) {
        systemPrompt = story.getStoryContext(chatId);
        if (!systemPrompt) {
            story.exitStory(chatId);
            systemPrompt = getPersonas()[personaIdx];
        }
    } else {
        systemPrompt = getPersonas()[personaIdx];
    }

    const memory = memoryMap.get(chatId);
    if (memory && memory !== "无") {
        systemPrompt = `关于用户的已知信息：${memory}\n\n${systemPrompt}`;
    }
    // 注入当前时间（人设5陆辰需要时间感知）
    const now = new Date();
    systemPrompt = `现在是${now.getHours()}点${String(now.getMinutes()).padStart(2, "0")}分。\n${systemPrompt}`;

    // 注入专属称呼
    const nickname = nicknameMap.get(chatId);
    if (nickname) {
        systemPrompt = `用户希望你称呼ta为：${nickname}\n${systemPrompt}`;
    }

    // 注入游戏上下文（仅非剧情模式）
    if (!story.isInStory(chatId)) {
        const gameCtx = games.getGameContext(chatId);
        if (gameCtx) {
            systemPrompt = `${systemPrompt}\n\n【游戏模式】${gameCtx}`;
        }
    }

    // 更新最后互动时间
    lastInteractionMap.set(chatId, Date.now());
    if (personaIdx !== 0 && !story.isInStory(chatId)) resetProactiveTimer(chatId);

    // 获取或创建历史
    if (!historyMap.has(chatId)) {
        historyMap.set(chatId, []);
    }
    const history = historyMap.get(chatId);

    // 添加用户消息
    history.push({ role: "user", content: message });

    // 调用AI（最多重试3次，过滤禁词）
    let reply;
    // 禁词（按人设区分）
    const FORBIDDEN = personaIdx === 2 ? ["姐姐"] : (personaIdx === 3 || personaIdx === 4) ? ["腿软", "硬了", "湿了", "想舔", "床上", "上床"] : [];
    for (let attempt = 0; attempt < 3; attempt++) {
        reply = await chat(history, systemPrompt);
        if (FORBIDDEN.length === 0 || !FORBIDDEN.some(w => reply.includes(w))) break;
        log(`[${chatId}] AI(${personaIdx + 1}) 命中禁词，重试 ${attempt + 1}/3`);
    }

    log(`[${chatId}] AI(${personaIdx + 1}) 原始回复:\n${reply}\n---`);

    // 剧情模式元数据处理
    const hasStageAdvance = story.isInStory(chatId) && reply.includes("[STAGE:NEXT]");

    // 解析并存储选择元数据
    if (story.isInStory(chatId)) {
        const choiceMeta = story.parseChoiceMetadata(reply);
        if (choiceMeta) {
            story.storeChoiceMeta(chatId, choiceMeta);
        }
    }

    // 检测CG触发
    if (story.isInStory(chatId)) {
        const cgMatch = reply.match(/\[CG:([^\]]+)\]/g);
        if (cgMatch) {
            for (const tag of cgMatch) {
                const cgName = tag.replace(/\[CG:/, "").replace(/\]/, "");
                if (story.unlockCG(chatId, cgName)) {
                    log("[" + chatId + "] CG解锁: " + cgName);
                    await sendReply(req.body, "CG「" + cgName + "」已解锁");
                }
            }
        }
    }

    // 动态好感度调整（AI根据用户言行自动加减，非选项轮次）
    if (story.isInStory(chatId)) {
        const affDelta = story.parseAffectionDelta(reply);
        if (affDelta !== null) {
            story.adjustAffection(chatId, affDelta);
            log("[" + chatId + "] 好感度" + (affDelta > 0 ? "+" : "") + affDelta + " (当前:" + story.getAffection(chatId) + ")");
            if (story.getAffectionNotify(chatId)) {
                await sendReply(req.body, "好感度" + (affDelta > 0 ? "+" : "") + affDelta + "（当前" + story.getAffection(chatId) + "）");
            }
        }
    }

    // 清理元数据标记
    if (story.isInStory(chatId)) {
        reply = story.cleanReply(reply);
    }

    // 人设1（转接员）和除人设3哥哥外的所有人设：完整发送
    if (personaIdx !== 2) {
        history.push({ role: "assistant", content: reply });
        if (history.length > MAX_HISTORY) history.splice(0, 2);
        const typingDelay = 2000 + Math.random() * 3000;
        await new Promise(r => setTimeout(r, typingDelay));

        // 人设2（江枫）：动作/环境描写和对话分开发送
        if (personaIdx === 1) {
            // 先提取选项区（-----包裹），避免选项内的（）被误拆为动作
            const choiceBlockMatch = reply.match(/-----\n([\s\S]*?)\n-----/);
            let body = reply;
            let choiceText = "";
            if (choiceBlockMatch) {
                choiceText = choiceBlockMatch[1];
                body = reply.replace(/-----\n[\s\S]*?\n-----\n?/, "").trim();
            }

            // 拆分动作和对话（选项在后面单独处理）
            const segments = body.split(/(（[^）]*）)/g).filter(s => s.trim());
            if (segments.length > 1) {
                for (const seg of segments) {
                    if (/^（[^）]*）$/.test(seg.trim())) {
                        const inner = seg.trim().replace(/^（/, "").replace(/）$/, "");
                        const parts = inner.split(/[，。]/g).filter(s => s.trim());
                        for (let i = 0; i < parts.length; i++) {
                            await sendReply(req.body, "【" + parts[i].trim() + "】");
                            const delay = getMsgDelay(parts[i].trim()) + (i === parts.length - 1 ? 1500 : 0);
                            await new Promise(r => setTimeout(r, delay));
                        }
                    } else {
                        const parts = seg.trim().split(/[，。]/g).filter(s => s.trim());
                        for (let i = 0; i < parts.length; i++) {
                            await sendReply(req.body, parts[i].trim());
                            const delay = getMsgDelay(parts[i].trim()) + (i === parts.length - 1 ? 1500 : 0);
                            await new Promise(r => setTimeout(r, delay));
                        }
                    }
                }
            } else if (body) {
                await sendReply(req.body, body);
            }

            // 选项在正文处理完后单独发送
            if (choiceText) {
                await new Promise(r => setTimeout(r, 2000));
                await sendReply(req.body, "—— 做出你的选择 ——");
                await new Promise(r => setTimeout(r, 1000));
                const choiceLines = choiceText.split("\n").map(s => s.trim()).filter(s => /^[A-D][.。]\s/.test(s));
                for (const c of choiceLines) {
                    await sendReply(req.body, c);
                    await new Promise(r => setTimeout(r, getMsgDelay(c)));
                }
            }
        } else {
            await sendReply(req.body, reply);
        }
    } else {
        // 人设3（哥哥）：去标点，按空格和标点自然断句
        const limit = MAX_LENGTH[personaIdx];
        const rawParts = reply.split(/[\s。，！？、；：\.\,\!\?\;\:]+/).filter(s => s.trim());
        const segments = rawParts.reduce((acc, part) => {
            const clean = part.replace(/[。，！？、；：""''（）()【】《》·\.\,\!\\?\;\:\"\'\(\)\[\]\{\}\s]/g, "");
            if (!clean) return acc;
            if (acc.length > 0 && acc[acc.length - 1].length + clean.length <= limit) {
                acc[acc.length - 1] += clean;
            } else {
                acc.push(clean);
            }
            return acc;
        }, []);

        const fullReply = segments.join("");
        history.push({ role: "assistant", content: fullReply });
        if (history.length > MAX_HISTORY) history.splice(0, 2);

        const typingDelay = 2000 + Math.random() * 3000;
        await new Promise(r => setTimeout(r, typingDelay));

        for (const chunk of segments) {
            await sendReply(req.body, chunk);
            await new Promise(r => setTimeout(r, 800 + Math.random() * 1200));
        }
    }
    // 成语接龙：AI已回复，标记已开始
    if (games.isGameActive(chatId)) {
        games.markIdiomStarted(chatId);
    }
    // 剧情模式：章节推进
    if (hasStageAdvance) {
        const advanced = story.advanceChapter(chatId);
        if (advanced === -1) {
            const ending = story.getEndingType(chatId);
            const endingDesc = story.getEndingDescription(ending);
            log(`[${chatId}] 全剧终！结局: ${ending}`);
            await new Promise(r => setTimeout(r, 1000));
            await sendReply(req.body, "《自由之外》全剧终\n结局：「" + ending + "」\n" + endingDesc);
        } else if (advanced) {
            story.incrementRound(chatId);
            await new Promise(r => setTimeout(r, 800));
            await sendReply(req.body, "第" + (advanced - 1) + "章完成 — 即将进入第" + advanced + "章");
        }
    }
    // 检测用户消息中是否包含时间安排，自动提取提醒
    const timeKeywords = /\d{1,2}[点:：]\d{1,2}|下课|放学|下班|考试|开会|出门|到家|约会|面试|上课|起床/;
    if (message && timeKeywords.test(message)) {
        extractReminders(history).then(reminders => {
            if (reminders.length === 0) return;
            const pending = loadPendingReminders();
            for (const r of reminders) {
                pending.push({ chatId, time: r.time, content: r.content, personaIdx });
                log(`[${chatId}] 新提醒: ${r.time} ${r.content}`);
            }
            savePendingReminders(pending);
        }).catch(() => {});
    }
    // 每N条消息触发一次记忆提取
    const count = (msgCountMap.get(chatId) || 0) + 1;
    msgCountMap.set(chatId, count);
    if (count >= MEMORY_INTERVAL) {
        msgCountMap.set(chatId, 0);
        const existing = memoryMap.get(chatId) || "";
        extractFacts(history, existing).then(facts => {
            if (facts && facts !== "无") {
                const merged = existing ? `${existing}\n${facts}` : facts;
                memoryMap.set(chatId, merged);
                saveMemories();
                log(`[${chatId}] 记忆更新: ${facts}`);
            }
        }).catch(() => {});
    }

    res.json({});
});

// ===== Socket.io 网页聊天 =====
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

function buildReplySegments(reply) {
    const segments = [];
    let body = reply;
    let choiceOpts = [];

    // 方式1：提取 ----- 包裹的选项区
    const choiceBlockMatch = body.match(/-----?\s*\r?\n([\s\S]*?)\r?\n\s*-----?/);
    if (choiceBlockMatch) {
        const choiceText = choiceBlockMatch[1];
        body = body.replace(/-----?\s*\r?\n[\s\S]*?\r?\n\s*-----?\r?\n?/, "").trim();
        choiceOpts = choiceText.split(/\r?\n/).map(s => s.trim()).filter(s => /^[A-D][.。、]\s/.test(s));
    }

    // 方式2（兜底）：正文末尾检测独立的 A/B/C/D 选项行（2-4个连续）
    if (choiceOpts.length === 0) {
        const lines = body.split(/\r?\n/);
        const choiceIndices = [];
        for (let i = lines.length - 1; i >= 0; i--) {
            if (/^[A-D][.。、]\s/.test(lines[i].trim())) {
                choiceIndices.unshift(i);
            } else if (choiceIndices.length > 0 && lines[i].trim() !== "") {
                break;
            }
        }
        if (choiceIndices.length >= 2 && choiceIndices.length <= 4) {
            choiceOpts = choiceIndices.map(i => lines[i].trim());
            for (const i of choiceIndices.reverse()) {
                lines.splice(i, 1);
            }
            body = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
        }
    }

    // 拆分动作和对话
    const parts = body.split(/(（[^）]*）)/g).filter(s => s.trim());
    if (parts.length > 1) {
        for (const seg of parts) {
            if (/^（[^）]*）$/.test(seg.trim())) {
                const inner = seg.trim().replace(/^（/, "").replace(/）$/, "");
                const subParts = inner.split(/[，。]/g).filter(s => s.trim());
                for (const s of subParts) {
                    segments.push({ type: "narration", text: s.trim() });
                }
            } else {
                const subParts = seg.trim().split(/[，。]/g).filter(s => s.trim());
                for (const s of subParts) {
                    segments.push({ type: "ai", text: s.trim() });
                }
            }
        }
    } else if (body) {
        segments.push({ type: "ai", text: body });
    }

    // 选项
    if (choiceOpts.length > 0) {
        segments.push({ type: "choices", options: choiceOpts });
    }
    return segments;
}

io.on("connection", (socket) => {
    const chatId = "web_" + socket.id.substring(0, 8);
    log(`[${chatId}] 网页连接`);

    // 发送初始状态
    const pIdx = personaMap.get(chatId) ?? 0;
    const inStory = story.isInStory(chatId);
    socket.emit("chat:state", {
        persona: pIdx,
        storyActive: inStory,
        affection: inStory ? story.getAffection(chatId) : null,
        stage: inStory ? story.getAffectionStage(chatId).name : ""
    });

    // 切换人设
    socket.on("chat:switch", (data) => {
        const idx = data.persona ?? 0;
        const pwd = data.password ?? "";

        // 人设1免密码，人设2-6需要6位数字密码
        if (idx > 0) {
            const targetNum = String(idx + 1);
            if (personaPasswords[targetNum] !== pwd) {
                const currentIdx = personaMap.get(chatId) ?? 0;
                socket.emit("chat:state", { persona: currentIdx, storyActive: story.isInStory(chatId), affection: story.isInStory(chatId) ? story.getAffection(chatId) : null, stage: story.isInStory(chatId) ? story.getAffectionStage(chatId).name : "" });
                socket.emit("chat:response", { segments: [{ type: "narration", text: "密码错误。" }] });
                socket.emit("chat:log", { type: "system", text: "切换人设" + (idx + 1) + "密码错误" });
                return;
            }
        }

        personaMap.set(chatId, idx);
        historyMap.delete(chatId);
        if (idx !== 1 && story.isInStory(chatId)) story.exitStory(chatId);
        socket.emit("chat:log", { type: "system", text: "切换至人设" + (idx + 1) });
    });

    // 进入剧情模式
    socket.on("chat:story-enter", async () => {
        const pIdx = personaMap.get(chatId) ?? 0;
        if (pIdx !== 1) {
            socket.emit("chat:response", {
                segments: [{ type: "narration", text: "剧情模式仅限江枫人设使用，请先切换到江枫。" }],
                storyState: { active: false, affection: null, stage: "" }
            });
            return;
        }
        const prog = story.startStory(chatId);
        if (!prog) return;
        if (story.isPendingIntro(chatId)) {
            // 新人：弹窗展示欢迎引导
            socket.emit("chat:response", {
                segments: [],
                storyState: { active: true, affection: story.getAffection(chatId), stage: story.getAffectionStage(chatId).name },
                modal: { type: "story-welcome" }
            });
            return;
        }
        // 继续游戏
        await processWebMessage(socket, chatId, "开启剧情模式，请用江枫的人设进入当前章节。", true);
    });

    // 退出剧情
    socket.on("chat:story-exit", () => {
        story.exitStory(chatId);
        historyMap.delete(chatId);
        socket.emit("chat:response", {
            segments: [{ type: "narration", text: "已退出剧情模式。进度已保存。" }],
            storyState: { active: false, affection: null, stage: "" },
            gameActive: false
        });
    });

    // 剧情选择
    socket.on("chat:choice", async (data) => {
        const choice = data.choice;
        if (!story.isInStory(chatId) || !/^[A-D]$/.test(choice)) return;
        const delta = story.applyChoice(chatId, choice);
        if (delta !== 0) {
            socket.emit("chat:affection", {
                delta, current: story.getAffection(chatId),
                stage: story.getAffectionStage(chatId).name
            });
        }
        await processWebMessage(socket, chatId, "[用户选择了选项" + choice + "]", false);
    });

    // 用户档案查询
    socket.on("chat:user-profile", () => {
        const nickname = nicknameMap.get(chatId) || "";
        const memory = memoryMap.get(chatId) || "";
        const reminders = [];  // pending_reminders.json is keyed differently, skip for now
        socket.emit("chat:user-profile", { nickname, memory, reminders });
    });

    // 用户档案更新
    socket.on("chat:user-profile-update", (data) => {
        if (data.nickname !== undefined) {
            if (data.nickname) {
                nicknameMap.set(chatId, data.nickname);
            } else {
                nicknameMap.delete(chatId);
            }
            saveNicknames();
        }
        socket.emit("chat:user-profile", {
            nickname: nicknameMap.get(chatId) || "",
            memory: memoryMap.get(chatId) || "",
            reminders: []
        });
    });

    // 用户消息
    socket.on("chat:message", async (data) => {
        log(`[${chatId}] 收到网页消息: ${data.message}`);
        const msg = data.message;

        // 剧情新手引导：待开始状态，拦截非确认词（但放行帮助命令）
        if (story.isPendingIntro(chatId) && (personaMap.get(chatId) ?? 0) === 1) {
            const helpCommands = /^(玩法|身份|机制|章节|指令)$/;
            if (helpCommands.test(msg.trim())) {
                // 放行帮助命令到 processWebMessage 处理
                await processWebMessage(socket, chatId, msg, false);
                return;
            }
            const confirmWords = /^(开始|进入|确认|好|好的|嗯|可以|来吧|开始吧|进入剧情|出发|走|行|ok|OK|Ok|1|是|是的|对|没错|当然|好呀|好啊|来吧来吧|搞起|冲|开冲|gogogo|来了|我来也|准备|准备好了|我准备好了|快开始|赶紧|赶紧的|速度|速度速度|开|启程|走起|走你)$/;
            if (!confirmWords.test(msg.trim())) {
                socket.emit("chat:response", {
                    segments: [{ type: "ai", text: "准备好开始了吗？\n回复「好」「开始」或「进入」来开启剧情。\n回复「玩法」查看身份和玩法介绍。" }],
                    storyState: { active: true, affection: story.getAffection(chatId), stage: story.getAffectionStage(chatId).name }
                });
                return;
            }
            // 确认词 → 发送多步开场动画
            const openingLines = [
                { type: "narration", text: "现在，深呼吸。" },
                { type: "narration", text: "雨夜，便利店门口..." },
                { type: "narration", text: "摩托车的引擎声由远到近。靠在车上的男人看了你一眼。故事，从这一刻开始。" }
            ];
            for (let i = 0; i < openingLines.length; i++) {
                setTimeout(() => {
                    socket.emit("chat:response", {
                        segments: [openingLines[i]],
                        storyState: { active: true, affection: story.getAffection(chatId), stage: story.getAffectionStage(chatId).name }
                    });
                }, (i + 1) * 1500);
            }
            // 延迟调用AI进入第一章
            setTimeout(async () => {
                await processWebMessage(socket, chatId, "开启剧情模式，请用江枫的人设进入当前章节。", true);
            }, openingLines.length * 1500 + 800);
            return;
        }

        await processWebMessage(socket, chatId, msg, false);
    });

    socket.on("disconnect", () => {
        log(`[${chatId}] 网页断开`);
    });
});

async function processWebMessage(socket, chatId, message, isStoryInit) {
    log(`[${chatId}] processWebMessage 开始 isStoryInit=${isStoryInit} msg="${message.substring(0, 50)}"`);
    const personaIdx = personaMap.get(chatId) ?? 0;
    lastInteractionMap.set(chatId, Date.now());
    const inStory = story.isInStory(chatId);
    const trimmed = message.trim();

    // ============ 文本命令拦截 ============
    // 清空记忆
    if (trimmed === "清空记忆") {
        historyMap.set(chatId, []);
        socket.emit("chat:response", { segments: [{ type: "narration", text: "对话记忆已清空。" }] });
        return;
    }

    // 当前人设
    if (trimmed === "当前人设") {
        const names = ["转接员", "江枫", "哥哥", "夏鸣星", "陆辰", "小乖"];
        socket.emit("chat:response", { segments: [{ type: "narration", text: "当前人设：" + names[personaIdx] + "（人设" + (personaIdx + 1) + "）" }] });
        return;
    }

    // 切换人设（支持密码验证，与人设1免密）
    const switchMatch = trimmed.match(/^(?:切换)?(?:人设|人格)([1-6])(?:\s+(\d{6}))?$/);
    if (switchMatch) {
        const targetNum = switchMatch[1];
        const targetIdx = parseInt(targetNum) - 1;
        const inputPwd = switchMatch[2] || "";

        // 人设1免密码
        if (targetIdx === 0) {
            personaMap.set(chatId, 0);
            historyMap.delete(chatId);
            if (story.isInStory(chatId)) story.exitStory(chatId);
            socket.emit("chat:response", { segments: [{ type: "narration", text: "已切换至人设1（转接员）。" }] });
            socket.emit("chat:state", { persona: 0, storyActive: false, affection: null, stage: "" });
            return;
        }

        // 人设2-6：需密码
        if (!inputPwd) {
            socket.emit("chat:response", { segments: [{ type: "narration", text: "请带上6位数字密码。格式：切换人设" + targetNum + " XXXXXX" }] });
            return;
        }
        if (personaPasswords[targetNum] !== inputPwd) {
            socket.emit("chat:response", { segments: [{ type: "narration", text: "密码错误。" }] });
            return;
        }

        personaMap.set(chatId, targetIdx);
        historyMap.delete(chatId);
        if (targetIdx !== 1 && story.isInStory(chatId)) story.exitStory(chatId);
        const names = ["转接员", "江枫", "哥哥", "夏鸣星", "陆辰", "小乖"];
        socket.emit("chat:response", { segments: [{ type: "narration", text: "已切换至" + names[targetIdx] + "（人设" + targetNum + "）。" }] });
        socket.emit("chat:state", { persona: targetIdx, storyActive: targetIdx === 1 && story.isInStory(chatId), affection: targetIdx === 1 && story.isInStory(chatId) ? story.getAffection(chatId) : null, stage: targetIdx === 1 && story.isInStory(chatId) ? story.getAffectionStage(chatId).name : "" });
        return;
    }

    // 退出剧情
    if (trimmed === "退出剧情") {
        if (story.isInStory(chatId)) {
            story.exitStory(chatId);
            historyMap.delete(chatId);
            socket.emit("chat:response", { segments: [{ type: "narration", text: "已退出剧情模式，回到日常聊天。进度已保存，下次发送 剧情模式 继续。" }], storyState: { active: false, affection: null, stage: "" } });
        } else {
            socket.emit("chat:response", { segments: [{ type: "narration", text: "你当前不在剧情模式中。" }] });
        }
        return;
    }

    // 剧情模式（仅限江枫 - 人设2）
    if (trimmed === "剧情模式") {
        if (personaIdx !== 1) {
            socket.emit("chat:response", { segments: [{ type: "narration", text: "剧情模式仅限人设2（江枫）使用。请先切换到江枫再试。" }] });
            return;
        }
        if (games.isGameActive(chatId)) {
            socket.emit("chat:response", { segments: [{ type: "narration", text: "请先退出当前游戏再开始剧情。发送 退出游戏 结束。" }] });
            return;
        }
        const prog = story.startStory(chatId);
        if (!prog) {
            socket.emit("chat:response", { segments: [{ type: "narration", text: "剧情加载失败，请稍后再试。" }] });
            return;
        }
        if (prog.chapter === -1) {
            socket.emit("chat:response", { segments: [{ type: "narration", text: "你已完成《自由之外》全部十章剧情。解锁称号「归处」。故事虽然结束了，但回忆永远都在。" }], storyState: { active: true, affection: story.getAffection(chatId), stage: story.getAffectionStage(chatId).name } });
            story.exitStory(chatId);
            return;
        }
        // 新人引导
        if (story.isPendingIntro(chatId)) {
            socket.emit("chat:response", {
                segments: [],
                storyState: { active: true, affection: story.getAffection(chatId), stage: story.getAffectionStage(chatId).name },
                modal: { type: "story-welcome" }
            });
            return;
        }
        // 继续游戏：走AI
        await processWebMessage(socket, chatId, "开启剧情模式，请用江枫的人设进入当前章节。", true);
        return;
    }

    // 聊天回顾
    if (trimmed === "聊天回顾") {
        const mem = memoryMap.get(chatId);
        const text = mem && mem !== "无" ? "关于你的已知信息：\n" + mem : "暂无关于你的记忆。多聊聊天我会记住更多~";
        socket.emit("chat:response", { segments: [{ type: "ai", text }] });
        return;
    }

    // 剧情相关命令（仅在剧情模式中）
    if (inStory && personaIdx === 1) {
        if (trimmed === "玩法") {
            socket.emit("chat:response", {
                segments: [],
                storyState: { active: true, affection: story.getAffection(chatId), stage: story.getAffectionStage(chatId).name },
                modal: { type: "story-welcome" }
            });
            return;
        }
        if (trimmed === "身份") {
            socket.emit("chat:response", {
                segments: [],
                storyState: { active: true, affection: story.getAffection(chatId), stage: story.getAffectionStage(chatId).name },
                modal: { type: "story-help", topic: "identity" }
            });
            return;
        }
        if (trimmed === "机制") {
            socket.emit("chat:response", {
                segments: [],
                storyState: { active: true, affection: story.getAffection(chatId), stage: story.getAffectionStage(chatId).name },
                modal: { type: "story-help", topic: "mechanics" }
            });
            return;
        }
        if (trimmed === "章节") {
            socket.emit("chat:response", {
                segments: [],
                storyState: { active: true, affection: story.getAffection(chatId), stage: story.getAffectionStage(chatId).name },
                modal: { type: "story-help", topic: "chapters" }
            });
            return;
        }
        if (trimmed === "指令") {
            socket.emit("chat:response", {
                segments: [],
                storyState: { active: true, affection: story.getAffection(chatId), stage: story.getAffectionStage(chatId).name },
                modal: { type: "story-help", topic: "commands" }
            });
            return;
        }
        if (trimmed === "好感度") {
            const cgs = story.getUnlockedCGs(chatId);
            const titles = story.getUnlockedTitles(chatId);
            const ending = story.getEndingType(chatId);
            const recall = story.getRecallContext(chatId);
            const parts = [];
            if (recall) {
                parts.push(recall);
            } else {
                parts.push("好感度：" + story.getAffection(chatId) + "/100（" + story.getAffectionStage(chatId).name + "）");
                parts.push("结局路线：" + ending);
                if (cgs.length > 0) parts.push("CG：" + cgs.join("、"));
                if (titles.length > 0) parts.push("称号：" + titles.join("、"));
            }
            socket.emit("chat:response", {
                segments: [{ type: "ai", text: parts.join("\n") }],
                storyState: { active: true, affection: story.getAffection(chatId), stage: story.getAffectionStage(chatId).name }
            });
            return;
        }
        if (trimmed === "剧情回想") {
            const recall = story.getRecallContext(chatId);
            socket.emit("chat:response", {
                segments: [{ type: "ai", text: recall || "暂无剧情进度。" }],
                storyState: { active: true, affection: story.getAffection(chatId), stage: story.getAffectionStage(chatId).name }
            });
            return;
        }
        if (trimmed === "重开剧情") {
            story.resetStory(chatId);
            socket.emit("chat:response", {
                segments: [],
                storyState: { active: true, affection: story.getAffection(chatId), stage: story.getAffectionStage(chatId).name },
                modal: { type: "story-welcome" }
            });
            return;
        }
        if (trimmed === "好感播报") {
            const enabled = story.getAffectionNotify(chatId);
            story.setAffectionNotify(chatId, !enabled);
            socket.emit("chat:response", {
                segments: [{ type: "narration", text: "好感播报已" + (!enabled ? "开启" : "关闭") }],
                storyState: { active: true, affection: story.getAffection(chatId), stage: story.getAffectionStage(chatId).name },
                affNotify: !enabled
            });
            return;
        }
    }

    // ============ 游戏系统 ============
    if (!inStory) {
        const gameResult = games.handleGameCommand(chatId, trimmed);
        if (gameResult.skipAI) {
            socket.emit("chat:response", {
                segments: [{ type: "narration", text: gameResult.reply }],
                gameActive: gameResult.gameActive
            });
            return;
        }
    }

    // ============ AI 调用 ============

    // 构建 systemPrompt
    let systemPrompt;
    if (inStory && personaIdx === 1) {
        systemPrompt = story.getStoryContext(chatId);
        if (!systemPrompt) { story.exitStory(chatId); systemPrompt = getPersonas()[personaIdx]; }
    } else {
        systemPrompt = getPersonas()[personaIdx];
    }

    // 注入游戏上下文
    if (!inStory && games.isGameActive(chatId)) {
        const gameCtx = games.getGameContext(chatId);
        if (gameCtx) systemPrompt = `${systemPrompt}\n\n【游戏模式】${gameCtx}`;
    }

    const memory = memoryMap.get(chatId);
    if (memory && memory !== "无") systemPrompt = `关于用户的已知信息：${memory}\n\n${systemPrompt}`;
    const now = new Date();
    systemPrompt = `现在是${now.getHours()}点${String(now.getMinutes()).padStart(2, "0")}分。\n${systemPrompt}`;

    // History
    if (!historyMap.has(chatId)) historyMap.set(chatId, []);
    const history = historyMap.get(chatId);
    history.push({ role: "user", content: message });

    // 发送打字状态
    socket.emit("chat:typing");

    // AI 调用（最多重试3次，过滤禁词）
    const FORBIDDEN = personaIdx === 2 ? ["姐姐"] : (personaIdx === 3 || personaIdx === 4) ? ["腿软", "硬了", "湿了", "想舔", "床上", "上床"] : [];
    const startTime = Date.now();
    let reply;
    try {
        for (let attempt = 0; attempt < 3; attempt++) {
            reply = await chat(history, systemPrompt);
            if (FORBIDDEN.length === 0 || !FORBIDDEN.some(w => reply.includes(w))) break;
            log(`[${chatId}] AI(${personaIdx + 1}) 命中禁词，重试 ${attempt + 1}/3`);
        }
    } catch (e) {
        log(`[${chatId}] AI调用失败: ${e.message || e}`);
        console.error(e);
        socket.emit("chat:response", { segments: [{ type: "ai", text: "调用失败，请重试。" }] });
        return;
    }
    const latency = ((Date.now() - startTime) / 1000).toFixed(1);

    log(`[${chatId}] AI(${personaIdx + 1}) 原始回复:\n${reply}\n---`);

    // 成语接龙：AI已回复，标记已开始
    if (games.isGameActive(chatId)) {
        games.markIdiomStarted(chatId);
    }

    // 剧情模式元数据处理
    let storyState = null;
    const gameActiveState = games.isGameActive(chatId) ? true : undefined;

    if (story.isInStory(chatId)) {
        // 选择元数据
        const cMeta = story.parseChoiceMetadata(reply);
        if (cMeta) story.storeChoiceMeta(chatId, cMeta);

        // 动态好感度
        const affDelta = story.parseAffectionDelta(reply);
        if (affDelta !== null) {
            story.adjustAffection(chatId, affDelta);
            socket.emit("chat:affection", {
                delta: affDelta, current: story.getAffection(chatId),
                stage: story.getAffectionStage(chatId).name
            });
        }

        // CG检测
        const cgMatch = reply.match(/\[CG:([^\]]+)\]/g);
        if (cgMatch) {
            for (const tag of cgMatch) {
                const cgName = tag.replace(/\[CG:/, "").replace(/\]/, "");
                if (story.unlockCG(chatId, cgName)) {
                    socket.emit("chat:cg", { name: cgName });
                }
            }
        }

        // 章节推进（必须在cleanReply之前检测，否则[STAGE:NEXT]会被清除）
        const hasStageAdvance = reply.includes("[STAGE:NEXT]");

        // 清理
        reply = story.cleanReply(reply);
        if (hasStageAdvance) {
            const advanced = story.advanceChapter(chatId);
            if (advanced === -1) {
                const ending = story.getEndingType(chatId);
                setTimeout(() => {
                    socket.emit("chat:response", {
                        segments: [{ type: "narration", text: "《自由之外》全剧终\n结局：「" + ending + "」" }]
                    });
                }, 2000);
            }
        }

        storyState = {
            active: true,
            affection: story.getAffection(chatId),
            stage: story.getAffectionStage(chatId).name
        };
    }

    // Segment reply (cleanReply already called above if in story)
    const segments = buildReplySegments(reply);

    // Save to history
    history.push({ role: "assistant", content: reply });
    if (history.length > MAX_HISTORY) history.splice(0, 2);

    if (inStory) story.incrementRound(chatId);

    // 发送响应
    socket.emit("chat:response", {
        segments,
        storyState,
        gameActive: gameActiveState,
        stats: { calls: 1, latency, tokens: reply.length }
    });

    socket.emit("chat:log", { type: "ai", text: `[${chatId}] AI(${personaIdx + 1}) ${reply.substring(0, 80)}...` });

    // 检测专属称呼
    const nicknameMatch = message.match(/(?:以后|可以|就|请|那)?叫我([一-龥a-zA-Z0-9]{1,8})(?:就好|吧|啦|哈|哦|呀|了|啊)?/);
    if (nicknameMatch) {
        const nick = nicknameMatch[1].trim();
        if (nick && !/^[你我他她它哪个怎么什么谁]$/.test(nick)) {
            nicknameMap.set(chatId, nick);
            saveNicknames();
            log(`[${chatId}] 称呼设置: ${nick}`);
        }
    }
    if (/不要叫我|别叫我|去掉称呼|清除称呼/.test(message)) {
        if (nicknameMap.has(chatId)) {
            nicknameMap.delete(chatId);
            saveNicknames();
            log(`[${chatId}] 称呼已清除`);
        }
    }

    // 自动提取提醒
    const timeKeywords = /\d{1,2}[点:：]\d{1,2}|下课|放学|下班|考试|开会|出门|到家|约会|面试|上课|起床/;
    if (message && timeKeywords.test(message)) {
        extractReminders(history).then(reminders => {
            if (reminders.length === 0) return;
            const pending = loadPendingReminders();
            for (const r of reminders) {
                pending.push({ chatId, time: r.time, content: r.content, personaIdx });
                log(`[${chatId}] 新提醒: ${r.time} ${r.content}`);
            }
            savePendingReminders(pending);
        }).catch(() => {});
    }

    // 每N条消息触发一次记忆提取
    const count = (msgCountMap.get(chatId) || 0) + 1;
    msgCountMap.set(chatId, count);
    if (count >= MEMORY_INTERVAL) {
        msgCountMap.set(chatId, 0);
        const existing = memoryMap.get(chatId) || "";
        extractFacts(history, existing).then(facts => {
            if (facts && facts !== "无") {
                const merged = existing ? `${existing}\n${facts}` : facts;
                memoryMap.set(chatId, merged);
                saveMemories();
                log(`[${chatId}] 记忆更新: ${facts}`);
            }
        }).catch(() => {});
    }
}

// 高可用隧道：子域名校验 + 健康检查 + 指数退避
const TUNNEL_SUBDOMAIN = "dvachat202605";
let tunnelRetryCount = 0;
let tunnelHealthTimer = null;
let activeTunnel = null;

function startTunnel(useSubdomain = true) {
    if (tunnelHealthTimer) { clearInterval(tunnelHealthTimer); tunnelHealthTimer = null; }

    const opts = { port: 3003 };
    if (useSubdomain) opts.subdomain = TUNNEL_SUBDOMAIN;

    localtunnel(opts)
        .then(tunnel => {
            const url = tunnel.url + "/chat";
            const gotSubdomain = new URL(tunnel.url).hostname.split(".")[0];

            // 关键：检测 localtunnel 是否偷换了子域名
            if (useSubdomain && gotSubdomain !== TUNNEL_SUBDOMAIN) {
                log(`[tunnel] 子域名被占用(${gotSubdomain})，等待释放...`);
                try { tunnel.close(); } catch (e) {}
                scheduleReconnect(true);
                return;
            }

            tunnelRetryCount = 0;
            activeTunnel = tunnel;
            const label = useSubdomain ? "外网地址" : "外网地址(备用)";
            if (useSubdomain || !currentTunnelUrl) currentTunnelUrl = url;
            log(label + " " + url);
            console.log(label + " " + url);

            tunnel.on("close", () => {
                log("[tunnel] 断开，重连中...");
                activeTunnel = null;
                scheduleReconnect(useSubdomain);
            });
            tunnel.on("error", err => {
                log("[tunnel] 错误 " + (err.message || err));
            });

            // 健康检查：每30秒验证隧道可用
            tunnelHealthTimer = setInterval(() => {
                const http = require("http");
                const checkUrl = new URL(url);
                const req = http.get({
                    hostname: checkUrl.hostname,
                    path: "/chat",
                    timeout: 10000
                }, res => {
                    if (res.statusCode !== 200) {
                        log("[tunnel] 健康检查 HTTP " + res.statusCode + "，重连...");
                        forceReconnect(useSubdomain);
                    }
                });
                req.on("error", () => {
                    log("[tunnel] 健康检查失败，重连...");
                    forceReconnect(useSubdomain);
                });
                req.on("timeout", () => { req.destroy(); });
            }, 30000);
        })
        .catch(err => {
            log("[tunnel] 启动失败 " + (err.message || err) + (useSubdomain ? " (固定)" : " (随机)"));
            scheduleReconnect(useSubdomain);
        });
}

function forceReconnect(useSubdomain = true) {
    if (tunnelHealthTimer) { clearInterval(tunnelHealthTimer); tunnelHealthTimer = null; }
    if (activeTunnel) {
        try { activeTunnel.close(); } catch (e) {}
        activeTunnel = null;
    }
    scheduleReconnect(useSubdomain);
}

function scheduleReconnect(useSubdomain = true) {
    tunnelRetryCount++;
    const delay = Math.min(3000 * Math.pow(2, tunnelRetryCount - 1), 60000);
    log(`[tunnel] ${delay / 1000}s后第${tunnelRetryCount}次重试...`);

    setTimeout(() => {
        if (tunnelRetryCount >= 5 && useSubdomain) {
            log("[tunnel] 固定子域名多次失败，临时用随机域名，5分钟后恢复");
            startTunnel(false);
            setTimeout(() => {
                log("[tunnel] 尝试恢复固定子域名...");
                forceReconnect(true);
                tunnelRetryCount = 0;
            }, 300000);
        } else {
            startTunnel(useSubdomain);
        }
    }, delay);
}

server.listen(3003, "0.0.0.0", () => {
    log("服务器启动成功 http://localhost:3003/chat");
    scheduler.start(historyMap, memoryMap, personaMap, lastInteractionMap, nextProactiveMap);
    startTunnel();
});
