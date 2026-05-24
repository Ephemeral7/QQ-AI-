const axios = require("axios");
const config = require("../config");

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

async function recognizeImage(imageUrl) {
    try {
        // 从QQ服务器下载图片到内存
        const imgResp = await axios.get(imageUrl, {
            responseType: "arraybuffer",
            timeout: 10000,
            headers: { "User-Agent": "Mozilla/5.0" }
        });
        const base64 = Buffer.from(imgResp.data).toString("base64");
        const mime = imgResp.headers["content-type"] || "image/jpeg";

        const response = await axios.post(
            OPENROUTER_URL,
            {
                model: config.VISION_MODEL,
                messages: [
                    {
                        role: "user",
                        content: [
                            { type: "text", text: "请完成两个任务：1.用一两句话描述这张图片的内容 2.推测用户在QQ聊天中发这张图可能想表达什么（例如：搞笑、吐槽、分享心情、求助、炫耀、单纯分享等）。请按以下格式输出：内容：xxx。意图：xxx。" },
                            { type: "image_url", image_url: { url: `data:${mime};base64,${base64}` } }
                        ]
                    }
                ],
                max_tokens: 150
            },
            {
                headers: {
                    "Authorization": `Bearer ${config.OPENROUTER_KEY}`,
                    "Content-Type": "application/json"
                }
            }
        );
        return response.data.choices[0].message.content;
    } catch (err) {
        console.log("[vision]", err.response?.data || err.message);
        return "";
    }
}

module.exports = recognizeImage;
