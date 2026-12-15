/** Connect to one private EOLab instance and count HTTP traffic per visitor. */
import {lookup} from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import {isIPv4} from "node:net";

/** @typedef {{address:string, site:string, port:number, secure:boolean}} Target */
/** @typedef {{path:string, status:number, sent:number, received:number, action?:string}} Transfer */

/**
 * Pin the connection address for this process. Only the HTTPS name goes into
 * the Host header, TLS handshake and certificate check. Never use a public fallback.
 * @param {string} site DNS name on the certificate.
 * @param {string} address Resolved IPv4 address of the local server.
 * @returns {Target} Private HTTPS destination.
 * @throws {Error} If the name is invalid or the address is outside the LAN ranges.
 */
export function privateTarget(site, address) {
    const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
    if (!site || site.length > 253 || isIPv4(site) || !site.split(".").every(part => label.test(part))) {
        throw new Error("Supply the site's HTTPS hostname without a scheme, port or path.");
    }
    if (!isIPv4(address) || !/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address)) {
        throw new Error("The destination must resolve to a private LAN IPv4 address.");
    }
    return {site, address, port: 443, secure: true};
}

/**
 * Select the local Compose app or resolve a private HTTPS deployment once.
 * @param {{site?:string, "connect-to"?:string}} options Launch arguments.
 * @returns {Promise<Target>} Fixed destination for all sessions.
 * @throws {Error} If only one name is supplied or private resolution fails.
 */
export async function resolveTarget({site, "connect-to": host}) {
    if (site === undefined && host === undefined) {
        return {site: "127.0.0.1:8000", address: "127.0.0.1", port: 8000, secure: false};
    }
    if (!site || !host) throw new Error("Use --site and --connect-to together.");
    const {address} = await lookup(host, {family: 4});
    return privateTarget(site, address);
}

/**
 * Keep server-issued ownership cookies and a single reusable connection for
 * one simulated browser. Requests are sequential and redirects are never followed.
 */
export class Session {
    /** @type {Map<string,string>} */
    #cookies = new Map();

    /** @param {Target} target Fixed server for this visitor. */
    constructor(target) {
        this.target = target;
        const Agent = target.secure ? https.Agent : http.Agent;
        this.agent = new Agent({keepAlive: true, maxSockets: 1});
    }

    /**
     * Send one JSON, map tile or form request for a browser API client. Count the
     * actual HTTP stream including headers, without TCP or TLS framing.
     * @param {Transfer} transfer Live counters for this request only.
     * @param {AbortSignal} signal Cancel on removal, stop or timeout.
     * @param {string} path EOLab route chosen by the client.
     * @param {RequestInit} [options] Browser client's request headers, method and optional JSON or form body.
     * @returns {Promise<Response>} Complete response for the client's normal decoder.
     * @throws {Error} On transport failure, cancellation or an oversized response.
     */
    async request(transfer, signal, path, options = {}) {
        const {site, address, secure, port} = this.target;
        const headers = new Headers(options.headers);
        headers.set("Host", site);
        headers.set("Accept-Encoding", "identity");
        headers.set("User-Agent", "EOLab-local-testbench");
        if (this.#cookies.size) headers.set("Cookie", [...this.#cookies.values()].join("; "));
        // Group map tiles together. The per-plan token and coordinates stay off disk.
        transfer.path = path.startsWith("/api/map-rendering/plans/") ? "/api/map-rendering/plans/{plan}/wms" : path;
        const body = options.body;
        if (body instanceof URLSearchParams) {
            headers.set("Content-Type", "application/x-www-form-urlencoded;charset=UTF-8");
        }
        const client = secure ? https : http;
        const request = client.request({
            hostname: address, port, servername: secure ? site : undefined, path,
            method: options.method ?? "GET", agent: this.agent,
            headers: Object.fromEntries(headers), signal,
        });
        let sentBefore = 0, receivedBefore = 0;
        /** Update partial transfers as data arrives, including on cancellation.
         * @returns {void} */
        function measure() {
            const socket = request.socket;
            if (!socket) return;
            transfer.sent = Math.max(transfer.sent, socket.bytesWritten - sentBefore);
            transfer.received = Math.max(transfer.received, socket.bytesRead - receivedBefore);
        }
        request.once("socket", socket => {
            sentBefore = socket.bytesWritten;
            receivedBefore = socket.bytesRead;
        });
        request.on("finish", measure);
        try {
            const response = await new Promise((resolve, reject) => {
                request.once("response", resolve);
                request.once("error", reject);
                request.end(body instanceof URLSearchParams ? body.toString() : body);
            });
            transfer.status = response.statusCode;
            for (const cookie of response.headers["set-cookie"] ?? []) {
                const pair = cookie.split(";", 1)[0];
                const [key] = pair.split("=", 1);
                if (key.startsWith("__Host-eolab-")) this.#cookies.set(key, pair);
            }
            const chunks = [];
            let bytes = 0;
            for await (const chunk of response) {
                measure();
                bytes += chunk.length;
                if (bytes > 8 * 1024 * 1024) throw new Error("Response exceeded 8 MiB. Narrow the Catalog search.");
                chunks.push(chunk);
            }
            if (transfer.status !== 200) throw new Error("HTTP " + transfer.status);
            return new Response(Buffer.concat(chunks), {headers: response.headers});
        } finally {
            measure();
        }
    }

    /** Release this visitor's sockets and private state.
     * @returns {void} */
    close() {
        this.agent.destroy();
        this.#cookies.clear();
    }
}
