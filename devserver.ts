import fs from "node:fs/promises";
import { execSync } from "node:child_process";
import http from "node:http";
import chalk from "chalk";
import { createServer } from "vite";
import { server as wisp } from "@mercuryworkshop/wisp-js/server";

import {
    normalizeWebsocketUrl,
    warnOnUrlEscape,
    runRspack,
    black,
    printBanner
} from "./devlib.ts";
import rspackConfig from "./rspack.config.ts";
import { ProxyPool, ProxySocketFactory, WispProxyTCPSocket, WispProxyUDPSocket } from "./packages/bootstrap/src/proxy-pool.ts";
import type { ProxyPoolConfig } from "./packages/bootstrap/src/common.ts";
import { wispTokenMatches, wispUrlWithToken } from "./packages/bootstrap/src/common.ts";
import { metrics, handleMetricsRequest } from "./packages/bootstrap/src/metrics.ts";
import { handleImpersonateRoutes } from "./packages/bootstrap/src/impersonate-api.ts";
import { serveHttp3Manifest, applyHttp3Headers } from "./packages/bootstrap/src/webtransport.ts";
import { createSignalRelay, handleSignalUpgrade, handleSignalInfo } from "./packages/bootstrap/src/signal.ts";

const image = await fs.readFile("./assets/scramjet-mini-noalpha.png");

const commit = execSync("git rev-parse --short HEAD", {
    encoding: "utf-8",
}).replace(/\r?\n|\r/g, "");
const branch = execSync("git rev-parse --abbrev-ref HEAD", {
    encoding: "utf-8",
}).replace(/\r?\n|\r/g, "");
const packagejson = JSON.parse(await fs.readFile("./package.json", "utf-8"));
const version = packagejson.version;

const DEMO_PORT = process.env.DEMO_PORT || 4141;
const WISP_PORT = process.env.WISP_PORT || 4142;

// In a GitHub Codespace, ports are private by default, which puts the
// forwarded URL behind a sign-in redirect. Make them public on startup
// so the printed demo/wisp links just work. Best effort; never fatal.
if (process.env.CODESPACE_NAME) {
    try {
        execSync(
            `gh codespace ports visibility ${DEMO_PORT}:public ${WISP_PORT}:public -c ${process.env.CODESPACE_NAME}`,
            { stdio: "ignore" }
        );
        console.log(
            chalk.green(`[codespace] Ports ${DEMO_PORT} & ${WISP_PORT} set to public`)
        );
    } catch {
        console.warn(
            chalk.yellow(
                "[codespace] Could not set port visibility to public (is gh installed/authed?)"
            )
        );
    }
}

// Optional shared secret for the wisp tunnel: when set, the dev server
// rejects wisp upgrades that don't carry ?token=<secret>, and the demo's
// wisp URL is stamped with the token so the browser always sends it.
const WISP_TOKEN = process.env.WISP_TOKEN || undefined;

// In a GitHub Codespace, ports are exposed at
// https://<codespace-name>-<port>.<forwarding-domain>/ — HTTPS with the
// port folded into the subdomain and no :port suffix. Appending ":<port>"
// (as the old code did) produces a URL that never resolves.
const codespaceUrl = (port: number | string) =>
    process.env.CODESPACE_NAME && process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN
        ? `https://${process.env.CODESPACE_NAME}-${port}.${process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}/`
        : null;

if (process.env.VITE_WISP_URL) {
    process.env.VITE_WISP_URL = wispUrlWithToken(
        normalizeWebsocketUrl(process.env.VITE_WISP_URL),
        WISP_TOKEN
    );
} else {
    const wispUrl =
        codespaceUrl(WISP_PORT)?.replace("https://", "wss://") ??
        `ws://localhost:${WISP_PORT}/`;
    process.env.VITE_WISP_URL = wispUrlWithToken(wispUrl, WISP_TOKEN);
}

let proxyFactory: ProxySocketFactory | null = null;

const proxyConfigRaw = process.env.PROXY_POOL;
if (proxyConfigRaw) {
    try {
        const proxyPoolConfig: ProxyPoolConfig = JSON.parse(proxyConfigRaw);
        if (proxyPoolConfig.proxies && proxyPoolConfig.proxies.length > 0) {
            const pool = new ProxyPool(proxyPoolConfig);
            proxyFactory = new ProxySocketFactory(pool);
            console.log(chalk.green(`[proxy] Initialized proxy pool with ${proxyPoolConfig.proxies.length} proxies`));
        }
    } catch (err) {
        console.error(chalk.red(`[proxy] Failed to parse PROXY_POOL config:`), err);
    }
}

const wispserver = http.createServer((req, res) => {
    // Impersonation + HTTP/3 API for the demo panel.
    applyHttp3Headers(res);
    if (handleImpersonateRoutes(req, res)) return;
    if (serveHttp3Manifest(req, res)) return;
    // P2P swarm peer counts for the demo settings panel.
    if (handleSignalInfo(req, res)) return;
    // Prometheus-format metrics for self-hosters; anything else is a
    // placeholder reply (the real work happens on upgrade).
    if (handleMetricsRequest(req, res)) return;
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("wisp server js rewrite");
});

const signalRelay = createSignalRelay();

// Removed `wisp.options` block here. The wisp server object does not have an `options` property, 
// causing a fatal TypeError. Wisp does not block private/loopback IPs by default.

wispserver.on("upgrade", (req, socket, head) => {
    // WebRTC signaling for the P2P swarm; consumes its own upgrade paths.
    if (
        handleSignalUpgrade(signalRelay, req, socket, head, (url) =>
            WISP_TOKEN ? wispTokenMatches(url, WISP_TOKEN) : true
        )
    ) {
        return;
    }
    if (WISP_TOKEN && !wispTokenMatches(req.url, WISP_TOKEN)) {
        socket.write(
            "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
        );
        socket.destroy();
        return;
    }
    metrics.wispConnectionsTotal++;
    metrics.wispConnectionsActive++;
    socket.once("close", () => {
        metrics.wispConnectionsActive--;
    });
    // Changed type to `any` to prevent TS strict type matching errors with wisp.routeRequest
    const connOptions: any = {}; 
    if (proxyFactory) {
        connOptions.TCPSocket = class extends WispProxyTCPSocket {
            constructor(hostname: string, port: number) {
                super(hostname, port, proxyFactory!);
            }
        };
        connOptions.UDPSocket = WispProxyUDPSocket;
    }
    wisp.routeRequest(req, socket, head, connOptions);
});

wispserver.listen(Number(WISP_PORT));

const server = await createServer({
    configFile: "./packages/demo/vite.config.ts",
    root: "./packages/demo",
    server: {
        host: true,
        port: Number(DEMO_PORT),
        strictPort: true,
    },
});

warnOnUrlEscape(server);

await server.listen();

const accent = (text: string) => chalk.hex("#f1855bff").bold(text);
const highlight = (text: string) => chalk.hex("#fdd76cff").bold(text);
const urlColor = (text: string) => chalk.hex("#64DFDF").underline(text);
const note = (text: string) => chalk.hex("#CDB4DB")(text);
const connector = chalk.hex("#8D99AE").dim("@");

const lines = [
    black()(`${highlight("SCRAMJET DEV SERVER")}`),
    black()(
        `${accent("demo")} ${connector} ${urlColor(
            codespaceUrl(DEMO_PORT) ?? `http://localhost:${DEMO_PORT}/`
        )}`
    ),
    black()(
        `${accent("wisp")} ${connector} ${urlColor(
            process.env.VITE_WISP_URL ?? ""
        )}`
    ),
    black()(chalk.dim(`[${branch}] ${commit} scramjet/${version}`)),
];

runRspack(rspackConfig);

printBanner(image, lines);