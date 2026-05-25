const localtunnel = require("localtunnel");
const fs = require("fs");

// 独立隧道进程——不随主服务重启，URL永久不变
let url = null;

function connect() {
    localtunnel({ port: 3003, subdomain: "qqchat2026dva0511" })
        .then(tunnel => {
            url = tunnel.url + "/chat";
            console.log("外网地址 " + url);
            fs.appendFileSync("debug.log", "外网地址 " + url + "\n");

            tunnel.on("close", () => {
                console.log("[tunnel] 断开，10秒后重连...");
                fs.appendFileSync("debug.log", "[tunnel] 断开，10秒后重连...\n");
                setTimeout(connect, 10000);
            });
            tunnel.on("error", err => {
                console.log("[tunnel] 错误 " + err.message);
                fs.appendFileSync("debug.log", "[tunnel] 错误 " + err.message + "\n");
            });
        })
        .catch(err => {
            console.log("[tunnel] 启动失败 " + err.message + "，10秒后重连...");
            fs.appendFileSync("debug.log", "[tunnel] 启动失败 " + err.message + "，10秒后重连...\n");
            setTimeout(connect, 10000);
        });
}

connect();

// 多重保活机制
setInterval(() => {}, 60000);
process.stdin.resume();

console.log("[tunnel] 隧道进程已启动");
