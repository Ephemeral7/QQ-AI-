const fs = require("fs");

const STORY_FILE = __dirname + "/../stories/xiaoyi_main.json";
const PROGRESS_FILE = __dirname + "/../story_progress.json";

let storyData = null;
function loadStory() {
    if (storyData) return storyData;
    try {
        storyData = JSON.parse(fs.readFileSync(STORY_FILE, "utf-8"));
    } catch (e) {
        console.log("[story] 读取剧情文件失败", e.message);
    }
    return storyData;
}

function loadProgress() {
    try {
        if (fs.existsSync(PROGRESS_FILE)) {
            return JSON.parse(fs.readFileSync(PROGRESS_FILE, "utf-8"));
        }
    } catch (e) {}
    return {};
}

function saveProgress(data) {
    fs.writeFileSync(PROGRESS_FILE, JSON.stringify(data, null, 2), "utf-8");
}

function getProgress(chatId) {
    const all = loadProgress();
    return all[chatId] || null;
}

// --- 好感度系统 ---

const AFFECTION_STAGES = [
    { min: 0,  max: 20, name: "冷淡",   desc: "他客气但疏远，像是隔着什么" },
    { min: 21, max: 40, name: "戒备",   desc: "他偶尔会多看你一眼，但话还是不多" },
    { min: 41, max: 60, name: "在意",   desc: "他开始记住你的事，虽然嘴上不承认" },
    { min: 61, max: 80, name: "挂念",   desc: "他会主动找你，找各种理由" },
    { min: 81, max: 100,name: "认定",   desc: "他看你的眼神已经藏不住了" }
];

function getAffection(chatId) {
    const prog = getProgress(chatId);
    return prog ? (prog.affection ?? 50) : 50;
}

function getAffectionStage(chatId) {
    const aff = getAffection(chatId);
    return AFFECTION_STAGES.find(s => aff >= s.min && aff <= s.max) || AFFECTION_STAGES[2];
}

function adjustAffection(chatId, delta) {
    const all = loadProgress();
    const prog = all[chatId];
    if (!prog) return;
    prog.affection = Math.max(0, Math.min(100, (prog.affection ?? 50) + delta));
    saveProgress(all);
}

// --- 选择元数据 ---

let choiceMetadataMap = new Map(); // chatId -> { A: delta, B: delta, C: delta }

function parseChoiceMetadata(reply) {
    const match = reply.match(/\[AFFECT:([^\]]+)\]/);
    if (!match) return null;
    const parts = match[1].split(",");
    const map = {};
    parts.forEach(p => {
        const m = p.match(/([A-D])([+-]\d+)/);
        if (m) map[m[1]] = parseInt(m[2]);
    });
    return map;
}

function parseAffectionDelta(reply) {
    const regex = /\[AFFECT:([+-]\d+)\]/g;
    let match;
    while ((match = regex.exec(reply)) !== null) {
        const val = parseInt(match[1]);
        if (!isNaN(val) && val >= -99 && val <= 99) return val;
    }
    return null;
}

function stripMetadata(reply) {
    return reply.replace(/\n?\s*\[AFFECT:[^\]]*\]\s*/g, "").trim();
}

function storeChoiceMeta(chatId, meta) {
    if (meta && Object.keys(meta).length > 0) {
        choiceMetadataMap.set(chatId, meta);
    }
}

function applyChoice(chatId, choice) {
    const meta = choiceMetadataMap.get(chatId);
    if (!meta || !meta[choice]) return 0;
    const delta = meta[choice];
    choiceMetadataMap.delete(chatId);
    adjustAffection(chatId, delta);
    return delta;
}

// --- CG系统 ---

function unlockCG(chatId, cgName) {
    const all = loadProgress();
    const prog = all[chatId];
    if (!prog) return false;
    if (!prog.unlockedCGs) prog.unlockedCGs = [];
    if (prog.unlockedCGs.includes(cgName)) return false;
    prog.unlockedCGs.push(cgName);
    saveProgress(all);
    return true;
}

function getUnlockedCGs(chatId) {
    const prog = getProgress(chatId);
    return prog ? (prog.unlockedCGs || []) : [];
}

// --- 称号系统 ---

function unlockTitle(chatId, title) {
    const all = loadProgress();
    const prog = all[chatId];
    if (!prog) return false;
    if (!prog.unlockedTitles) prog.unlockedTitles = [];
    if (prog.unlockedTitles.includes(title)) return false;
    prog.unlockedTitles.push(title);
    saveProgress(all);
    return true;
}

function getUnlockedTitles(chatId) {
    const prog = getProgress(chatId);
    return prog ? (prog.unlockedTitles || []) : [];
}

// --- 结局判定 ---

function getEndingType(chatId) {
    const aff = getAffection(chatId);
    if (aff < 40) return "雾散";
    if (aff <= 75) return "归处";
    return "余生";
}

function getEndingDescription(endingType) {
    switch (endingType) {
        case "雾散":
            return "Bad End — 他把钥匙放在桌上，说'你值得更好的'，转身走进了雨里。有些相遇，注定只是路过。";
        case "归处":
            return "Normal End — 煎蛋糊了，但他给了你一把钥匙。窗外的日出和第一次他发给你的照片是同一个方向。";
        case "余生":
            return "True End — 煎蛋、钥匙、戒指。他说'以前一个人骑车跑长途，现在觉得有个人坐在后座也挺好。这辈子，就你了。'";
        default:
            return "";
    }
}

// --- 回想模式 ---

function getRecallContext(chatId) {
    const story = loadStory();
    const prog = getProgress(chatId);
    if (!story || !prog) return null;

    const parts = [];
    parts.push("【剧情回想模式】");
    parts.push("以下是你在《" + story.title + "》中经历过的关键场景：");
    parts.push("");

    prog.summaries.forEach((s, i) => {
        parts.push("第" + (i + 1) + "章：" + s);
    });

    parts.push("");
    parts.push("已解锁CG：" + (prog.unlockedCGs && prog.unlockedCGs.length > 0 ? prog.unlockedCGs.join("、") : "暂无"));
    parts.push("已解锁称号：" + (prog.unlockedTitles && prog.unlockedTitles.length > 0 ? prog.unlockedTitles.join("、") : "暂无"));
    parts.push("好感度：" + (prog.affection ?? 50) + "/100（" + getAffectionStage(chatId).name + "）");

    if (prog.chapter === -1) {
        const ending = getEndingType(chatId);
        parts.push("结局：" + ending + " — " + getEndingDescription(ending));
    }

    return parts.join("\n");
}

// --- 核心 ---

function startStory(chatId) {
    const story = loadStory();
    if (!story) return null;

    const existing = getProgress(chatId);
    if (existing) return existing;

    const progress = {
        chapter: 1,
        roundCount: 0,
        summaries: [],
        flags: {},
        affection: 50,
        unlockedCGs: [],
        unlockedTitles: []
    };

    const all = loadProgress();
    all[chatId] = progress;
    saveProgress(all);
    return progress;
}

function exitStory(chatId) {
    const all = loadProgress();
    const existed = !!all[chatId];
    delete all[chatId];
    saveProgress(all);
    if (existed) console.log(`[story] exitStory: ${chatId} 已清除`);
}

function isInStory(chatId) {
    return !!getProgress(chatId);
}

function getStoryContext(chatId) {
    const story = loadStory();
    const progress = getProgress(chatId);
    if (!story || !progress) return null;

    const chapter = story.chapters[progress.chapter - 1];
    if (!chapter) return null;

    const stage = getAffectionStage(chatId);
    const parts = [];

    parts.push("【主线剧情模式】");
    parts.push("你正在以江枫的身份参与剧情《" + story.title + "》第" + progress.chapter + "章：" + chapter.title);
    parts.push("当前好感度：" + (progress.affection ?? 50) + "/100 — " + stage.name + "（" + stage.desc + "）");
    parts.push("");
    parts.push("【最高优先级——必须先回应用户】");
    parts.push("用户刚发来的消息是你接下来要回应的内容。你必须围绕用户说的话来回复，不能无视、不能跳过、不能自己说自己的。即使你需要推进剧情，也必须先自然接住用户的话茬，再顺势过渡到剧情。如果用户的话和当前场景毫无关系，也要先回应ta说的话，再找机会拉回剧情。");
    parts.push("");

    if (progress.summaries.length > 0) {
        parts.push("【前情提要——以下剧情已经发生，必须严格遵守作为当前对话的背景】");
        progress.summaries.forEach((s, i) => {
            parts.push("第" + (i + 1) + "章：" + s);
        });
        parts.push("");
    }

    parts.push("【当前场景】");
    parts.push(chapter.scene);
    parts.push("");

    parts.push("【环境描写——每章首次回复和场景切换时必须】");
    parts.push("本章第一次回复或场景发生切换时，先用（xxx）写一段环境描写，由远到近推进镜头：");
    parts.push("1. 远景：天气、天空、城市轮廓、时间感（如：雨丝从灰蒙蒙的天际落下，街灯在远处一盏盏亮起）");
    parts.push("2. 中景：所在位置的环境要素（如：便利店屋檐很窄，雨水顺着招牌往下淌，在地上砸出一排水花）");
    parts.push("3. 近景：角色周围的具体细节（如：他靠在摩托车上，黑色皮衣的肩线被雨水打湿，指尖夹着一根没点燃的烟）");
    parts.push("三层写完后再开始对话。描写必须紧扣当前场景，不可偏题。");
    parts.push("");

    // CG提示
    if (chapter.cg_moments && chapter.cg_moments.length > 0) {
        parts.push("【本章CG时刻——在这些关键节点用更细腻的环境和氛围描写，标注[CG:名称]】");
        chapter.cg_moments.forEach(cg => {
            parts.push("- " + cg.condition + " → CG:「" + cg.name + "」");
        });
        parts.push("");
    }

    parts.push("【本章关键事件】");
    chapter.key_events.forEach((e, i) => {
        parts.push((i + 1) + ". " + e);
    });
    parts.push("");
    parts.push("【剧情目标】");
    parts.push(chapter.goal);
    parts.push("");

    if (chapter.transition) {
        parts.push("【完成后过渡】");
        parts.push(chapter.transition);
        parts.push("");
    }

    // 结局变体（终章专用）
    if (progress.chapter === 10 || (chapter.endings && chapter.endings.length > 0)) {
        const endingType = getEndingType(chatId);
        parts.push("【当前结局路线：" + endingType + "】");
        parts.push(getEndingDescription(endingType));
        if (chapter.endings && chapter.endings[endingType]) {
            parts.push("结局专属剧情要求：" + chapter.endings[endingType]);
        }
        parts.push("");
    }

    parts.push("【回复格式——必须严格遵守】");
    parts.push("");
    parts.push("你的每条回复由两部分组成：");
    parts.push("1. 正文：（动作描写）对话内容（动作和对话都必须有，缺一不可）");
    parts.push("2. 选项：在正文下方给出A/B/C/D选项");
    parts.push("");
    parts.push("完整示例：");
    parts.push("（靠在门框上看了你一眼）今天过得怎么样。");
    parts.push("");
    parts.push("-----");
    parts.push("A. 还行，你呢");
    parts.push("B. 不太好，能陪我聊聊吗");
    parts.push("C. 见到你就好了");
    parts.push("-----");
    parts.push("[AFFECT:A+5,B+10,C+15]");
    parts.push("");
    parts.push("关键规则：");
    parts.push("- 从第2轮对话开始，每2-3轮必须出一次选项");
    parts.push("- 选项必须紧跟正文，用-----分隔，AFFECT行紧跟最后一个-----");
    parts.push("- 每个选项必须是一句完整的话，禁止空内容，禁止只写一个词");
    parts.push("- 根据选项的亲密度灵活设定好感度变化数值：正面选项可用+1~+99，负面选项可用-1~-99，数值越大变化越大");
    parts.push("- 关键剧情转折点的选项可以给较大的数值（如+30、-25），日常对话的选项给较小的数值（如+3、-8）");
    parts.push("- 用户回复字母后自然推进剧情，下轮对话不再重复选项");
    parts.push("- 好感度阶段：" + stage.name + "，" + stage.desc + "，据此调整选项的亲密度");
    parts.push("");
    parts.push("【好感度动态调整】");
    parts.push("除了选项之外，你也可以根据用户在对话中的言行举止直接调整好感度：");
    parts.push("- 在回复末尾添加 [AFFECT:+N] 或 [AFFECT:-N]（N为1~99的数字）");
    parts.push("- 用户说了让你感动/开心/心疼的话 → [AFFECT:+3] 到 [AFFECT:+15]");
    parts.push("- 用户说了冷淡/敷衍/伤人的话 → [AFFECT:-3] 到 [AFFECT:-15]");
    parts.push("- 日常普通对话不需要加，只在用户言行明显触动你时才加");
    parts.push("- 此标记和选项的AFFECT行可以共存，但优先级低于选项（先处理选项加分，此标记用于非选项轮次）");
    parts.push("示例：（轻笑了一声）你说这话的时候眼睛都不敢看我。\n[AFFECT:+5]");
    parts.push("");
    parts.push("【其他规则】");
    parts.push("- 情节与前情提要连贯，不前后矛盾");
    parts.push("- 本章目标达成时标注[STAGE:NEXT]");
    parts.push("- CG时刻标注[CG:名称]并精致描写");

    return parts.join("\n");
}

function checkStageAdvance(reply, chatId) {
    if (!reply || !reply.includes("[STAGE:NEXT]")) return false;

    const story = loadStory();
    const all = loadProgress();
    const progress = all[chatId];
    if (!story || !progress) return false;

    const chapter = story.chapters[progress.chapter - 1];
    if (!chapter) return false;

    const summary = "《" + chapter.title + "》" + chapter.goal;
    progress.summaries.push(summary);

    if (progress.chapter < story.chapters.length) {
        progress.chapter++;
        progress.roundCount = 0;
        // 章节推进时检查称号解锁
        if (progress.affection >= 70 && progress.chapter >= 7) {
            unlockTitle(chatId, "勇敢的人");
        }
        if (progress.chapter === 10 && progress.affection >= 50) {
            unlockTitle(chatId, "归处");
        }
    } else {
        progress.chapter = -1;
        const ending = getEndingType(chatId);
        unlockTitle(chatId, ending);
        if (ending === "余生") unlockTitle(chatId, "余生");
        unlockTitle(chatId, "归处");
    }

    saveProgress(all);
    return true;
}

function advanceChapter(chatId) {
    const story = loadStory();
    const all = loadProgress();
    const progress = all[chatId];
    if (!story || !progress) return false;

    const chapter = story.chapters[progress.chapter - 1];
    if (!chapter) return false;

    const summary = "《" + chapter.title + "》" + chapter.goal;
    progress.summaries.push(summary);

    if (progress.chapter < story.chapters.length) {
        progress.chapter++;
        progress.roundCount = 0;
        // 章节推进时检查CG解锁
        if (progress.affection >= 70 && progress.chapter >= 7) {
            unlockTitle(chatId, "勇敢的人");
        }
        if (progress.chapter === 10 && progress.affection >= 50) {
            unlockTitle(chatId, "归处");
        }
        saveProgress(all);
        return progress.chapter;
    } else {
        progress.chapter = -1;
        const ending = getEndingType(chatId);
        unlockTitle(chatId, ending);
        if (ending === "余生") unlockTitle(chatId, "余生");
        unlockTitle(chatId, "归处");
        saveProgress(all);
        return -1;
    }
}

function cleanReply(reply) {
    let cleaned = reply.replace(/\n?\s*\[STAGE:NEXT\]\s*/g, "");
    cleaned = stripMetadata(cleaned);
    cleaned = cleaned.replace(/\n?\s*\[CG:[^\]]*\]\s*/g, "");
    return cleaned.trim();
}

function incrementRound(chatId) {
    const all = loadProgress();
    const progress = all[chatId];
    if (progress) {
        progress.roundCount = (progress.roundCount || 0) + 1;
        saveProgress(all);
    }
}

function resetStory(chatId) {
    const all = loadProgress();
    all[chatId] = {
        chapter: 1,
        roundCount: 0,
        summaries: [],
        flags: {},
        affection: 50,
        unlockedCGs: [],
        unlockedTitles: [],
        affectionNotify: true
    };
    saveProgress(all);
    return all[chatId];
}

function setAffectionNotify(chatId, enabled) {
    const all = loadProgress();
    const prog = all[chatId];
    if (!prog) return;
    prog.affectionNotify = enabled;
    saveProgress(all);
}

function getAffectionNotify(chatId) {
    const prog = getProgress(chatId);
    return prog ? (prog.affectionNotify !== false) : true; // 默认开启
}

function getPersonaPrompt() {
    delete require.cache[require.resolve("../config")];
    return require("../config").PERSONAS;
}

function isPendingIntro(chatId) {
    const prog = getProgress(chatId);
    return prog && prog.chapter === 1 && prog.summaries.length === 0 && prog.roundCount === 0;
}

module.exports = {
    startStory,
    exitStory,
    isInStory,
    isPendingIntro,
    getProgress,
    getStoryContext,
    checkStageAdvance,
    advanceChapter,
    cleanReply,
    incrementRound,
    getPersonaPrompt,
    // 好感度
    getAffection,
    getAffectionStage,
    adjustAffection,
    // 选择
    parseChoiceMetadata,
    parseAffectionDelta,
    storeChoiceMeta,
    applyChoice,
    // CG
    unlockCG,
    getUnlockedCGs,
    // 称号
    unlockTitle,
    getUnlockedTitles,
    // 结局
    getEndingType,
    getEndingDescription,
    // 回想
    getRecallContext,
    // 元数据
    stripMetadata,
    // 重置 + 播报开关
    resetStory,
    setAffectionNotify,
    getAffectionNotify
};
