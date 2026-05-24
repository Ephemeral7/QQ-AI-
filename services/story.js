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
    delete all[chatId];
    saveProgress(all);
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

    parts.push("【互动规则】");
    parts.push("1. 先回应用户说的话，再推进剧情，不可自说自话。");
    parts.push("2. 用户不按剧本回答时灵活调整，不强行拉回。");
    parts.push("3. 根据好感度阶段（" + stage.name + "）调整亲密度，不跳阶段。");
    parts.push("");
    parts.push("【剧情规则】");
    parts.push("1. 每条回复以（动作描写）开头，再接对话。示例：（靠在门框上看了你一眼）今天过得怎么样。");
    parts.push("2. 情节必须与前情提要连贯，不前后矛盾。");
    parts.push("3. 关键事件全部覆盖但不一次抛完。");
    parts.push("4. 本章目标达成时标注 [STAGE:NEXT]。");
    parts.push("5. CG时刻标注 [CG:名称] 并精致描写。");
    parts.push("");
    parts.push("【选择系统——最重要，每条回复都必须检查】");
    parts.push("每3轮对话必须出一次选项！从现在开始，本次回复就出选项！");
    parts.push("格式：");
    parts.push("-----");
    parts.push("A. 选项一");
    parts.push("B. 选项二");
    parts.push("C. 选项三");
    parts.push("-----");
    parts.push("[AFFECT:A+5,B-5,C+10]");
    parts.push("正面选项+5~15，消极选项-5~15，中立0~5。用户回复字母选择。");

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
    } else {
        progress.chapter = -1;
        // 终章：解锁结局称号
        const ending = getEndingType(chatId);
        unlockTitle(chatId, ending);
        if (ending === "余生") unlockTitle(chatId, "余生");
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

module.exports = {
    startStory,
    exitStory,
    isInStory,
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
