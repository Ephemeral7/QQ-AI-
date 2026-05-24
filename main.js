const express = require("express");
const axios = require("axios");
const fs = require("fs");
const chat = require("./services/ai");
const recognizeImage = require("./services/vision");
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
const MAX_LENGTH = [30, 10, 25, 20, 25, 15];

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
        const names = ["人设1（转接员）", "人设2（哥哥）", "人设3（萧逸）", "人设4（夏鸣星）", "人设5（蔡徐坤）", "人设6（宝宝）"];
        const name = names[personaIdx] || "未知人设";
        await sendReply(req.body, `当前：${name}`);
        return res.json({});
    }

    // 切换人设指令
    const names = ["人设1（转接员）", "人设2（哥哥）", "人设3（萧逸）", "人设4（夏鸣星）", "人设5（蔡徐坤）", "人设6（宝宝）"];
    const trimmed = message.trim();

    // 人设1（转接员）：免密码，直接切换
    if (trimmed === "人设1" || trimmed === "切换人设1" || trimmed.includes("切换人设1")) {
        personaMap.set(chatId, 0);
        historyMap.delete(chatId);
        log(`[${chatId}] 切换至人设1（转接员）`);
        await sendReply(req.body, "已切换至人设1（转接员）。");
        return res.json({});
    }

    // 人设2-6：需密码
    const switchMatch = trimmed.match(/^(?:切换)?人设([2-6])\s+(\d{6})$/);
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
        log(`[${chatId}] 切换至${names[targetIdx]}`);
        await sendReply(req.body, `已切换至${names[targetIdx]}。`);
        return res.json({});
    }

    // 人设2-6 无密码或格式错误
    if (/^(?:切换)?人设[2-6]$/.test(trimmed)) {
        await sendReply(req.body, "请带上6位数字密码。格式：切换人设X XXXXXX");
        return res.json({});
    }

    // 获取当前人设（每次动态读取，修改即时生效）
    const systemPrompt = getPersonas()[personaIdx];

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
    const FORBIDDEN = personaIdx === 1 ? ["姐姐"] : (personaIdx === 3 || personaIdx === 4) ? ["腿软", "硬了", "湿了", "想舔", "床上", "上床"] : [];
    for (let attempt = 0; attempt < 3; attempt++) {
        reply = await chat(history, systemPrompt);
        if (FORBIDDEN.length === 0 || !FORBIDDEN.some(w => reply.includes(w))) break;
        log(`[${chatId}] AI(${personaIdx + 1}) 命中禁词，重试 ${attempt + 1}/3`);
    }

    log(`[${chatId}] AI(${personaIdx + 1}): ${reply}`);

    // 人设1（转接员）和人设3-6：完整发送
    if (personaIdx === 0 || personaIdx >= 2) {
        history.push({ role: "assistant", content: reply });
        if (history.length > MAX_HISTORY) history.splice(0, 2);
        const typingDelay = 2000 + Math.random() * 3000;
        await new Promise(r => setTimeout(r, typingDelay));

        // 人设3（萧逸）：动作/环境描写和对话分开发送
        if (personaIdx === 2) {
            // 用空行分割（兼容 \n\n 和 \r\n\r\n）
            const parts = reply.split(/\n\s*\n/);
            if (parts.length >= 2) {
                const action = parts[0].trim();
                const dialogue = parts.slice(1).join("\n").trim();
                if (action && dialogue) {
                    await sendReply(req.body, action);
                    await new Promise(r => setTimeout(r, 800 + Math.random() * 1200));
                    await sendReply(req.body, dialogue);
                } else {
                    await sendReply(req.body, reply);
                }
            } else {
                await sendReply(req.body, reply);
            }
        } else {
            await sendReply(req.body, reply);
        }
    } else {
        // 人设2（哥哥）：去标点，按空格和标点自然断句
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
    res.json({});
});

app.listen(3003, () => {
    log("服务器启动成功");
});
