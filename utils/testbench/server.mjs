/** Serve the testbench on loopback only. No EOLab route is mounted here. */
import {readFileSync} from "node:fs";
import http from "node:http";
import {parseArgs} from "node:util";
import {Bench} from "./bench.mjs";
import {resolveTarget} from "./session.mjs";

const assets = new Map([
    ["/", {type: "text/html", content: readFileSync(new URL("index.html", import.meta.url))}],
    ["/panel.js", {type: "text/javascript", content: readFileSync(new URL("panel.js", import.meta.url))}],
    ["/panel.css", {type: "text/css", content: readFileSync(new URL("panel.css", import.meta.url))}],
]);

/**
 * Serve a small fixed set of files and same-origin JSON commands. Require
 * the literal loopback Host even for reads. Never proxy browser-supplied URLs.
 * @param {Bench} bench Run owned by this local server.
 * @returns {http.Server} Unbound control server. Closing it stops all work.
 */
export function createPanel(bench) {
    const server = http.createServer(async (request, response) => {
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Content-Security-Policy",
            "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'");
        const host = "127.0.0.1:" + request.socket.localPort;
        if (request.headers.host !== host) return response.writeHead(403).end();
        const file = assets.get(request.url);
        if (request.method === "GET" && file) {
            return response.writeHead(200, {"Content-Type": file.type + "; charset=utf-8"}).end(file.content);
        }
        if (request.url !== "/control") return response.writeHead(404).end();
        if (request.method !== "POST" || request.headers.origin !== "http://" + host ||
            request.headers["content-type"] !== "application/json") return response.writeHead(403).end();
        if (!request.headers["content-length"] || Number(request.headers["content-length"]) > 65536) {
            return response.writeHead(413).end();
        }
        response.setHeader("Content-Type", "application/json");
        try {
            let body = "";
            request.setEncoding("utf8");
            for await (const chunk of request) body += chunk;
            bench.control(JSON.parse(body));
            response.end(JSON.stringify(bench.report()));
        } catch (error) {
            response.writeHead(400).end(JSON.stringify({error: error.message}));
        }
    });
    const timer = setInterval(() => bench.tick(), 100);
    server.on("close", () => {
        clearInterval(timer);
        bench.stop("", "shutdown");
    });
    return server;
}

if (import.meta.main) {
    const {values} = parseArgs({options: {site: {type: "string"}, "connect-to": {type: "string"}}});
    const bench = new Bench(await resolveTarget(values));
    const panel = createPanel(bench);
    panel.listen(8765, "127.0.0.1", () => {
        console.log("Open http://127.0.0.1:8765/ to set up users. Press Ctrl+C to quit.");
    });
    process.on("SIGINT", () => panel.close());
    process.on("SIGTERM", () => panel.close());
}
