const axios = require("axios");
const config = require("../config");

async function chat(history, systemPrompt) {
    try {
        const messages = [
            { role: "system", content: systemPrompt },
            ...history
        ];

        const response = await axios.post(
            config.BASE_URL,
            {
                model: config.MODEL,
                messages,
                max_tokens: 400,
                thinking: { type: "disabled" }
            },
            {
                headers: {
                    "Authorization": `Bearer ${config.API_KEY}`,
                    "Content-Type": "application/json"
                }
            }
        );
        return response.data.choices[0].message.content;
    } catch (err) {
        console.log(err.response?.data || err.message);
        return "调用失败";
    }
}

module.exports = chat;
