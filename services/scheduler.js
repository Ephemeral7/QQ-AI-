const axios = require("axios");
const fs = require("fs");
const chat = require("./ai");
const story = require("./story");
function getPersonas() {
    delete require.cache[require.resolve("../config")];
    return require("../config").PERSONAS;
}

const NAPCAT_API = "http://127.0.0.1:3001";
const SCHEDULE_FILE = "schedule.json";
const REMINDER_FILE = "pending_reminders.json";

const sentToday = new Set();

let historyMap;
let memoryMap;
let personaMap;
let lastInteractionMap;
let nextProactiveMap;
let lastInactivityCheck = 0;

function loadTasks() {
    try {
        if (fs.existsSync(SCHEDULE_FILE)) {
            return JSON.parse(fs.readFileSync(SCHEDULE_FILE, "utf-8"));
        }
    } catch (e) {
        console.log("[scheduler] 读取任务文件失败");
    }
    return [];
}

function loadReminders() {
    try {
        if (fs.existsSync(REMINDER_FILE)) {
            return JSON.parse(fs.readFileSync(REMINDER_FILE, "utf-8"));
        }
    } catch (e) {}
    return [];
}

function saveReminders(data) {
    fs.writeFileSync(REMINDER_FILE, JSON.stringify(data, null, 2), "utf-8");
}

async function sendScheduledMessage(chatId, text) {
    const isGroup = chatId.startsWith("group_");
    const msg = { message: text };
    if (isGroup) {
        msg.group_id = chatId.replace("group_", "");
        await axios.post(`${NAPCAT_API}/send_group_msg`, msg);
    } else {
        msg.user_id = chatId.replace("user_", "");
        await axios.post(`${NAPCAT_API}/send_private_msg`, msg);
    }
}

function buildContext(chatId) {
    const parts = [];

    // 长期记忆
    const memory = memoryMap.get(chatId);
    if (memory && memory !== "无") {
        parts.push(`关于用户的已知信息：${memory}`);
    }

    // 最近几条对话
    const history = historyMap.get(chatId);
    if (history && history.length > 0) {
        const recent = history.slice(-6)
            .map(m => `${m.role === "user" ? "用户" : "AI"}：${m.content}`)
            .join("\n");
        parts.push(`最近对话：\n${recent}`);
    }

    return parts.length > 0 ? parts.join("\n\n") : "";
}

async function checkAndRun() {
    const now = new Date();
    const timeStr = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const today = now.toDateString();

    for (const key of sentToday) {
        if (!key.endsWith(today)) sentToday.delete(key);
    }

    const tasks = loadTasks();
    for (const task of tasks) {
        if (task.time !== timeStr) continue;

        const taskKey = `${task.chatId}_${task.time}_${today}`;
        if (sentToday.has(taskKey)) continue;
        sentToday.add(taskKey);

        // 剧情模式中跳过定时任务，避免干扰
        if (story.isInStory(task.chatId)) continue;

        try {
            const systemPrompt = getPersonas()[task.personaIdx];
            const context = buildContext(task.chatId);
            const messages = [];

            if (context) {
                messages.push({
                    role: "user",
                    content: `${context}\n\n---\n${task.prompt}\n（以上是对话背景，请基于背景自然回应，不要编造背景中不存在的事。）`
                });
            } else {
                messages.push({
                    role: "user",
                    content: `${task.prompt}\n（没有之前的对话记录，这是第一次主动打招呼，保持简单自然，不要预设任何用户信息。）`
                });
            }

            const reply = await chat(messages, systemPrompt);
            const logLine = `[scheduler] 发送给 ${task.chatId} (人设${task.personaIdx + 1}): ${reply}\n`;
            fs.appendFileSync("debug.log", logLine);
            console.log(logLine.trim());
            await sendScheduledMessage(task.chatId, reply);
        } catch (err) {
            console.log("[scheduler]", err.message);
        }
    }

    // 动态提醒：AI从聊天中提取的一次性时间安排（模糊匹配 + 50%概率）
    const reminders = loadReminders();
    const matched = reminders.filter(r => {
        if (r.time !== timeStr) return false;
        return Math.random() < 0.5; // 50%概率发送，避免每次都准确
    });
    const remaining = reminders.filter(r => r.time !== timeStr);

    for (const r of matched) {
        // 剧情模式中跳过动态提醒，避免干扰
        if (story.isInStory(r.chatId)) continue;

        try {
            const systemPrompt = getPersonas()[r.personaIdx];
            const context = buildContext(r.chatId);
            const prompt = context
                ? `${context}\n\n---\n用户之前在对话中提到：${r.content}。现在时间到了，请用人设风格自然地询问或关心一下。简短自然，不要编造上下文里没有的事。`
                : `用户之前提到：${r.content}。现在时间到了，请用人设风格自然地关心一下。简短自然。`;

            const reply = await chat(
                [{ role: "user", content: prompt }],
                systemPrompt
            );
            const logLine = `[scheduler] 动态提醒 ${r.chatId} (人设${r.personaIdx + 1}): ${r.content} → ${reply}\n`;
            fs.appendFileSync("debug.log", logLine);
            console.log(logLine.trim());
            await sendScheduledMessage(r.chatId, reply);
        } catch (err) {
            console.log("[scheduler]", err.message);
        }
    }

    if (matched.length > 0) {
        saveReminders(remaining);
    }

    // 非活跃检测：每分钟检查一次
    if (now - lastInactivityCheck > 60000) {
        lastInactivityCheck = now;
        for (const [chatId, personaIdx] of personaMap) {
            const lastTime = lastInteractionMap.get(chatId) || 0;
            const inactiveMin = (now - lastTime) / 60000;

            // 统一主动消息：所有人设（除转接员）随机2-5小时（剧情模式中跳过）
            if (personaIdx !== 0 && !story.isInStory(chatId)) {
                const due = nextProactiveMap.get(chatId) || 0;
                if (due > 0 && now > due) {
                    try {
                        const systemPrompt = getPersonas()[personaIdx];
                        const prompt = `用户有一阵没说话了 用你的人设风格简短自然地发一条消息 不啰嗦 一句话就行`;
                        const reply = await chat([{ role: "user", content: prompt }], systemPrompt);
                        const logLine = `[scheduler] 主动消息 ${chatId} (人设${personaIdx + 1}): ${reply}\n`;
                        fs.appendFileSync("debug.log", logLine);
                        console.log(logLine.trim());
                        await sendScheduledMessage(chatId, reply);
                        const delay = 120 + Math.random() * 180;
                        nextProactiveMap.set(chatId, now + delay * 60000);
                    } catch (err) {}
                }
            }

            // 剧情模式：10分钟无互动自动退出
            if (story.isInStory(chatId) && inactiveMin >= 10) {
                story.exitStory(chatId);
                try {
                    await sendScheduledMessage(chatId, "剧情模式已超时退出，回到日常聊天。下次发送 剧情模式 继续。");
                } catch (err) {}
                const logLine = `[scheduler] 剧情超时退出 ${chatId}\n`;
                fs.appendFileSync("debug.log", logLine);
                console.log(logLine.trim());
            }

            // 早安晚安定时问候（仅私聊 + 当天有互动 + 不在剧情中 + 随机概率不骚扰）
            const today = now.toDateString();
            const lastDate = new Date(lastTime).toDateString();
            if (!chatId.startsWith("group_") && lastDate === today && !story.isInStory(chatId) && Math.random() < 0.7) {
                const hour = now.getHours();
                const min = now.getMinutes();

                // 早安：随机在 7:10-9:50 之间某个时间点触发（打散）
                if (hour >= 7 && hour <= 9) {
                    const greetKey = `morning_${chatId}_${today}`;
                    if (!sentToday.has(greetKey)) {
                        sentToday.add(greetKey);
                        try {
                            const systemPrompt = getPersonas()[personaIdx];
                            const prompt = `现在是早上${hour}点，用你的人设风格发一条早安问候，简短自然一句话，不要啰嗦。`;
                            const reply = await chat([{ role: "user", content: prompt }], systemPrompt);
                            const logLine = `[scheduler] 早安 ${chatId} (人设${personaIdx + 1}): ${reply}\n`;
                            fs.appendFileSync("debug.log", logLine);
                            console.log(logLine.trim());
                            await sendScheduledMessage(chatId, reply);
                        } catch (err) {}
                    }
                }

                // 晚安：随机在 22:10-23:20 之间某个时间点触发（打散）
                if ((hour === 22 && min > 10) || (hour === 23 && min <= 20)) {
                    const greetKey = `night_${chatId}_${today}`;
                    if (!sentToday.has(greetKey)) {
                        sentToday.add(greetKey);
                        try {
                            const systemPrompt = getPersonas()[personaIdx];
                            const prompt = `现在是晚上${hour}点，用你的人设风格发一条晚安问候，简短自然一句话，提醒早点休息但不要啰嗦。`;
                            const reply = await chat([{ role: "user", content: prompt }], systemPrompt);
                            const logLine = `[scheduler] 晚安 ${chatId} (人设${personaIdx + 1}): ${reply}\n`;
                            fs.appendFileSync("debug.log", logLine);
                            console.log(logLine.trim());
                            await sendScheduledMessage(chatId, reply);
                        } catch (err) {}
                    }
                }
            }
        }
    }
}

function start(_historyMap, _memoryMap, _personaMap, _lastInteractionMap, _nextProactiveMap) {
    historyMap = _historyMap;
    memoryMap = _memoryMap;
    personaMap = _personaMap;
    lastInteractionMap = _lastInteractionMap;
    nextProactiveMap = _nextProactiveMap;
    console.log("[scheduler] 定时任务已启动");
    checkAndRun();
    setInterval(checkAndRun, 60000);
}

module.exports = { start };
