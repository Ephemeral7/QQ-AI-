const gameStateMap = new Map();

const GAME_LIST = "可以玩的游戏：\n1. 猜数字 - 我随机想一个1-100的数字 你来猜\n2. 真心话大冒险 - 选真心话或大冒险 我来出题\n3. 成语接龙 - 我先说一个成语 你接最后一个字\n发送游戏名开始，发送 退出游戏 结束";

function handleGameCommand(chatId, message) {
    const trimmed = message.trim();
    const currentGame = gameStateMap.get(chatId);

    if (trimmed === "退出游戏") {
        if (currentGame) {
            gameStateMap.delete(chatId);
            return { reply: "游戏结束，有事先走一步。", skipAI: true };
        }
        return { handled: false };
    }

    if (trimmed === "玩游戏") {
        return { reply: GAME_LIST, skipAI: true };
    }

    if (trimmed === "猜数字") {
        const target = Math.floor(Math.random() * 100) + 1;
        gameStateMap.set(chatId, { game: "number_guess", target, guesses: 0 });
        return { reply: "我想好了一个1到100之间的数字，猜猜看？（输入数字来猜，发送 退出游戏 结束）", skipAI: true };
    }

    if (currentGame && currentGame.game === "number_guess") {
        const num = parseInt(trimmed, 10);
        if (isNaN(num) || num < 1 || num > 100) {
            gameStateMap.delete(chatId);
            return { handled: false };
        }
        currentGame.guesses++;
        if (num === currentGame.target) {
            gameStateMap.delete(chatId);
            return { reply: "猜对了！就是" + currentGame.target + "，用了" + currentGame.guesses + "次。", skipAI: true };
        }
        const hint = num > currentGame.target ? "大了" : "小了";
        return { reply: hint + "，第" + currentGame.guesses + "次猜。", skipAI: true };
    }

    if (trimmed === "真心话大冒险") {
        gameStateMap.set(chatId, { game: "truth_dare" });
        return { reply: "真心话还是大冒险？", skipAI: true };
    }

    if (currentGame && currentGame.game === "truth_dare") {
        if (trimmed === "真心话" || trimmed === "大冒险") {
            return { gameActive: true, gameType: "truth_dare" };
        }
        return { reply: "选真心话还是大冒险？发送 退出游戏 结束。", skipAI: true };
    }

    if (trimmed === "成语接龙") {
        gameStateMap.set(chatId, { game: "idiom_chain", started: false });
        return { gameActive: true, gameType: "idiom_chain", gameJustStarted: true };
    }

    if (currentGame && currentGame.game === "idiom_chain") {
        return { gameActive: true, gameType: "idiom_chain" };
    }

    return { handled: false };
}

function getGameContext(chatId) {
    const game = gameStateMap.get(chatId);
    if (!game) return "";

    if (game.game === "truth_dare") {
        return "当前在进行真心话大冒险游戏。用户刚选了真心话或大冒险。真心话就问一个有趣但不冒犯的问题，大冒险就给一个好玩但不过分的挑战。用你的人设风格来，简短即可。出完题后游戏回到等待选择状态，别替用户回答。";
    }
    if (game.game === "idiom_chain") {
        if (!game.started) {
            return "用户要玩成语接龙。你先说出一个成语开始（比如 一心一意），告诉用户用最后一个字接龙。用你的人设风格。";
        }
        return "当前在进行成语接龙。检查用户发的成语：1.首字必须匹配上一个成语的尾字（同音即可） 2.必须是真实成语 3.如果是生造词或接不上来就判输。通过后你再接一个成语。用你的人设风格，别太严肃。";
    }
    return "";
}

function isGameActive(chatId) {
    return gameStateMap.has(chatId);
}

function markIdiomStarted(chatId) {
    const game = gameStateMap.get(chatId);
    if (game && game.game === "idiom_chain") {
        game.started = true;
    }
}

module.exports = { handleGameCommand, getGameContext, isGameActive, markIdiomStarted };
