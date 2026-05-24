const express = require("express");
const axios = require("axios");
const fs = require("fs");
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
            await sendReply(req.body, "剧情模式模式仅限人设2（江枫）使用。请先切换到江枫再试。");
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
        // 新人引导
        const isNewGame = prog.chapter === 1 && prog.roundCount === 0 && prog.summaries.length === 0;
        if (isNewGame) {
            await sendReply(req.body, "欢迎进入《自由之外》主线剧情。\n\n玩法说明：\n- 关键节点会出现A/B/C/D选项，回复字母选择\n- 不同选择影响好感度，进而影响最终结局\n- 发送 好感度 查看当前进度\n- 发送 剧情回想 重温已解锁场景\n- 发送 退出剧情 回到日常聊天");
            await new Promise(r => setTimeout(r, 800));
        }

        const ctx = story.getStoryContext(chatId);
        await sendReply(req.body, "已进入剧情模式 —《自由之外》第" + prog.chapter + "章");
        await new Promise(r => setTimeout(r, 500));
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
        const clean = story.cleanReply(reply);
        await new Promise(r => setTimeout(r, 2000 + Math.random() * 3000));
        const segments = clean.split(/(（[^）]*）)/g).filter(s => s.trim());
        if (segments.length > 1) {
            for (const seg of segments) {
                const isAction = /^（[^）]*）$/.test(seg.trim());
                if (isAction) {
                    const inner = seg.trim().replace(/^（/, "").replace(/）$/, "");
                    const parts = inner.split(/[，。]/g).filter(s => s.trim());
                    for (let i = 0; i < parts.length; i++) {
                        await sendReply(req.body, "【" + parts[i].trim() + "】");
                        const delay = (i === parts.length - 1) ? (3000 + Math.random() * 2000) : (1500 + Math.random() * 1000);
                        await new Promise(r => setTimeout(r, delay));
                    }
                } else {
                    await sendReply(req.body, seg.trim());
                    await new Promise(r => setTimeout(r, 3000 + Math.random() * 2000));
                }
            }
        } else {
            await sendReply(req.body, clean);
        }
        story.incrementRound(chatId);
        story.checkStageAdvance(reply, chatId);
        return res.json({});
    }

    if (message.trim() === "退出剧情") {
        if (story.isInStory(chatId)) {
            story.exitStory(chatId);
            await sendReply(req.body, "已退出剧情模式，回到日常聊天。进度已保存，下次发送 剧情模式 继续。");
        } else {
            await sendReply(req.body, "你当前不在剧情模式中。");
        }
        return res.json({});
    }

    // 重开剧情（重置进度到第1章，好感度回到50）
    if (message.trim() === "重开剧情") {
        if (!story.isInStory(chatId)) {
            await sendReply(req.body, "你当前不在剧情模式中，请先发送 剧情模式 开始。");
            return res.json({});
        }
        story.exitStory(chatId);
        story.resetStory(chatId);
        await sendReply(req.body, "剧情已重置。进度回到第1章，好感度恢复至50。\n发送 剧情模式 重新开始。");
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

    log(`[${chatId}] AI(${personaIdx + 1}): ${reply}`);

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
            // 按所有（xxx）分割，旁白用【】分段发，对话直接发
            const segments = reply.split(/(（[^）]*）)/g).filter(s => s.trim());
            if (segments.length > 1) {
                for (const seg of segments) {
                    const isAction = /^（[^）]*）$/.test(seg.trim());
                    if (isAction) {
                        const inner = seg.trim().replace(/^（/, "").replace(/）$/, "");
                        const parts = inner.split(/[，。]/g).filter(s => s.trim());
                        for (let i = 0; i < parts.length; i++) {
                            await sendReply(req.body, "【" + parts[i].trim() + "】");
                            const delay = (i === parts.length - 1) ? (3000 + Math.random() * 2000) : (1500 + Math.random() * 1000);
                            await new Promise(r => setTimeout(r, delay));
                        }
                    } else {
                        await sendReply(req.body, seg.trim());
                        await new Promise(r => setTimeout(r, 3000 + Math.random() * 2000));
                    }
                }
            } else {
                await sendReply(req.body, reply);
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

app.listen(3003, () => {
    log("服务器启动成功");
    scheduler.start(historyMap, memoryMap, personaMap, lastInteractionMap, nextProactiveMap);
});
