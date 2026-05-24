const axios = require("axios");
const config = require("../config");

async function extractFacts(history, existingFacts) {
    const recentMessages = history.slice(-8).map(m => {
        const role = m.role === "user" ? "用户" : "AI";
        return `${role}：${m.content}`;
    }).join("\n");

    const prompt = `从以下最近的对话中提取关于用户的新信息（姓名、称呼、喜好、习惯、工作、心情、重要事件等）。
已有的用户信息：${existingFacts || "暂无"}
最近对话：
${recentMessages}

请列出新发现的信息（简短，每条一行，不要编号）。如果没有新信息就只回复"无"。`;

    try {
        const response = await axios.post(
            config.BASE_URL,
            {
                model: config.MODEL,
                messages: [{ role: "user", content: prompt }],
                max_tokens: 80,
                thinking: { type: "disabled" }
            },
            {
                headers: {
                    "Authorization": `Bearer ${config.API_KEY}`,
                    "Content-Type": "application/json"
                }
            }
        );
        return response.data.choices[0].message.content.trim();
    } catch (err) {
        console.log("[memory]", err.response?.data || err.message);
        return "无";
    }
}

async function extractReminders(history) {
    const recentMessages = history.slice(-6).map(m => {
        const role = m.role === "user" ? "用户" : "AI";
        return `${role}：${m.content}`;
    }).join("\n");

    const now = new Date();
    const dateStr = `${now.getMonth() + 1}月${now.getDate()}日`;

    const prompt = `今天是${dateStr}。从以下对话中找出用户提到的**今天**的时间安排（考试、下课、下班、出门、约会、吃饭等）。
每条格式：HH:MM|内容（如：20:20|用户下课）

最近对话：
${recentMessages}

如果没有今天的时间安排就只回复"无"。只列出现在对话中明确提到的今天的时间点，不要推测。`;

    try {
        const response = await axios.post(
            config.BASE_URL,
            {
                model: config.MODEL,
                messages: [{ role: "user", content: prompt }],
                max_tokens: 60,
                thinking: { type: "disabled" }
            },
            {
                headers: {
                    "Authorization": `Bearer ${config.API_KEY}`,
                    "Content-Type": "application/json"
                }
            }
        );
        const raw = response.data.choices[0].message.content.trim();
        if (!raw || raw === "无") return [];

        return raw.split("\n").map(line => {
            const match = line.match(/^(\d{1,2}:\d{2})\s*[|｜]\s*(.+)/);
            if (match) return { time: match[1].padStart(5, "0"), content: match[2] };
            return null;
        }).filter(Boolean);
    } catch (err) {
        console.log("[memory]", err.response?.data || err.message);
        return [];
    }
}

module.exports = { extractFacts, extractReminders };
