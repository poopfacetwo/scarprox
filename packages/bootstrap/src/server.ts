import { server as wisp } from "@mercuryworkshop/wisp-js/server";
import http from "http";
import { extract } from "tar";
import { Readable } from "stream";
import fs from "fs/promises";
import { join } from "node:path";
import {
	defaultConfig,
	EPOXY_TRANSPORT_PACKAGE_NAME,
	EPOXY_TRANSPORT_PINNED_MAJOR_VERSION,
	LIBCURL_TRANSPORT_PACKAGE_NAME,
	LIBCURL_TRANSPORT_PINNED_MAJOR_VERSION,
	REGISTRY_URL,
	SCRAMJET_CONTROLLER_PACKAGE_NAME,
	SCRAMJET_CONTROLLER_PINNED_MAJOR_VERSION,
	SCRAMJET_PACKAGE_NAME,
	SCRAMJET_UTILS_PACKAGE_NAME,
	SCRAMJET_UTILS_PINNED_MAJOR_VERSION,
	type BootstrapOptions,
	wispTokenMatches,
} from "./common.ts";
import { ProxyPool, ProxySocketFactory, WispProxyTCPSocket, WispProxyUDPSocket } from "./proxy-pool.ts";
import { metrics, handleMetricsRequest } from "./metrics.ts";
import { handleImpersonateRoutes } from "./impersonate-api.ts";
import {
	serveHttp3Manifest,
	applyHttp3Headers,
} from "./webtransport.ts";
import {
	createSignalRelay,
	handleSignalUpgrade,
	handleSignalInfo,
} from "./signal.ts";

const bootstrapRoot = import.meta.dirname;

type ServerBootstrapOptions = BootstrapOptions & {
	downloadedFilesDir: string;
};

let config: ServerBootstrapOptions;
let proxyFactory: ProxySocketFactory | null = null;
const signalRelay = createSignalRelay();

async function sendFile(
	res: http.ServerResponse,
	filePath: string,
	contentType: string
) {
	const data = await fs.readFile(filePath);
	res.writeHead(200, { "Content-Type": contentType });
	res.end(data);
}
const clientdata = await fs.readFile(
	join(bootstrapRoot, "bootstrap-client.js")
);
function routeRequest(
	req: http.IncomingMessage,
	res: http.ServerResponse
): boolean {
	if (!req.url) return false;

	applyHttp3Headers(res);

	if (req.url === "/metrics") {
		metrics.requests.other++;
		return handleMetricsRequest(req, res);
	}

	if (handleSignalInfo(req, res)) return;

	if (serveHttp3Manifest(req, res)) return true;

	if (handleImpersonateRoutes(req, res)) return true;

	if (req.url === config.swPath) {
		metrics.requests.sw++;
		res.writeHead(200, { "Content-Type": "application/javascript" });
		res.end(`importScripts("${config.scramjetControllerSwPath}");
addEventListener("fetch", (e) => {
	if ($scramjetController.shouldRoute(e)) {
		e.respondWith($scramjetController.route(e));
	}
});
`);

		return true;
	} else if (req.url === config.bootstrapInitPath) {
		metrics.requests.init++;
		res.writeHead(200, { "Content-Type": "application/javascript" });
		res.end(`async function initBootstrap() {
	const { init } = await import("data:text/javascript;base64,${Buffer.from(clientdata).toString("base64")}");
	return init(${JSON.stringify(config)});
}`);

		return true;
	}

	const pathsToFiles = {
		[config.scramjetControllerApiPath]:
			config.downloadedFilesDir + "controller/package/dist/controller.api.js",
		[config.scramjetControllerInjectPath]:
			config.downloadedFilesDir +
			"controller/package/dist/controller.inject.js",
		[config.scramjetControllerSwPath]:
			config.downloadedFilesDir + "controller/package/dist/controller.sw.js",
		[config.scramjetBundlePath]:
			config.downloadedFilesDir + "scramjet/package/dist/scramjet.js",
		[config.scramjetWasmPath]:
			config.downloadedFilesDir + "scramjet/package/dist/scramjet.wasm",
		[config.scramjetUtilsBundlePath]:
			config.downloadedFilesDir +
			"scramjet-utils/package/dist/scramjet-utils.js",

		[config.libcurlClientPath]:
			config.downloadedFilesDir + "libcurl-transport/package/dist/index.js",
	};
	if (req.url in pathsToFiles) {
		metrics.requests.file++;
		const filePath = pathsToFiles[req.url as keyof typeof pathsToFiles];
		const contentType = req.url.endsWith(".wasm")
			? "application/wasm"
			: "application/javascript";
		sendFile(res, filePath, contentType);
		return true;
	}

	return false;
}

function routeUpgrade(
	req: http.IncomingMessage,
	socket: any,
	head: Buffer
): boolean {
	if (!req.url) return false;
	// WebRTC signaling for the P2P swarm; consumes its own upgrade paths.
	if (
		handleSignalUpgrade(signalRelay, req, socket, head, (url) =>
			config.wispToken ? wispTokenMatches(url, config.wispToken) : true
		)
	) {
		return true;
	}
	if (!req.url.startsWith("/wisp/")) return false;
	if (!wispTokenMatches(req.url, config.wispToken)) {
		socket.write(
			"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
		);
		socket.destroy();
		return true;
	}

	metrics.wispConnectionsTotal++;
	metrics.wispConnectionsActive++;
	socket.once("close", () => {
		metrics.wispConnectionsActive--;
	});

	const connOptions: Record<string, unknown> = {};
	if (proxyFactory) {
		connOptions.TCPSocket = class extends WispProxyTCPSocket {
			constructor(hostname: string, port: number) {
				super(hostname, port, proxyFactory!);
			}
		};
		connOptions.UDPSocket = WispProxyUDPSocket;
	}

	wisp.routeRequest(req, socket, head, connOptions);
	return true;
}

export async function unpack(tarball: string, name: string) {
	if (!name) throw new Error("no package name!");
	const response = await fetch(tarball);
	if (!response.ok) {
		throw new Error(`Failed to download tarball: ${response.statusText}`);
	}

	const arrayBuffer = await response.arrayBuffer();
	const buffer = Buffer.from(arrayBuffer);

	await fs.mkdir(config.downloadedFilesDir, { recursive: true });
	const file = `${config.downloadedFilesDir}${name}.tgz`;
	await fs.writeFile(file, buffer);

	const packagedir = `${config.downloadedFilesDir}/${name}`;

	if (await fs.stat(packagedir).catch(() => false)) {
		await fs.rm(packagedir, { recursive: true, force: true });
	}
	await fs.mkdir(packagedir, { recursive: true });

	try {
		await extract({
			f: file,
			cwd: packagedir,
		});
		await fs.unlink(file);
	} catch (err) {
		console.error("Error extracting tarball:", err);
		await fs.unlink(file);
		throw err;
	}
}

async function getDownloadedPackageVersion(
	name: string
): Promise<string | null> {
	const packagedir = `${config.downloadedFilesDir}${name}`;
	try {
		const pkgJson = JSON.parse(
			(await fs.readFile(
				`${packagedir}/package/package.json`,
				"utf-8"
			)) as unknown as string
		);
		return pkgJson.version;
	} catch {
		return null;
	}
}

async function updateScramjet(controllerMeta: any) {
	const scramjetVersion =
		controllerMeta.devDependencies["@mercuryworkshop/scramjet"];

	console.log(`Fetching scramjet version: ${scramjetVersion}`);
	const scramjetRes = await fetch(
		`${REGISTRY_URL}${SCRAMJET_PACKAGE_NAME}/${scramjetVersion}`
	);
	const scramjetMeta = await scramjetRes.json();

	await unpack(scramjetMeta.dist.tarball, "scramjet");
	await unpack(controllerMeta.dist.tarball, "controller");
}

export async function findLatestVersionOfPackage(
	packageName: string,
	majorVersion: string
): Promise<NodePackageMeta> {
	const packageRes = await fetch(`${REGISTRY_URL}${packageName}`);
	const packageMeta = await packageRes.json();
	const versions = Object.keys(packageMeta.versions).filter((v) =>
		v.startsWith(`${majorVersion}.`)
	);
	const sortedVersions = versions.sort((a, b) => {
		const aParts = a.split(".").map(Number);
		const bParts = b.split(".").map(Number);
		for (let i = 0; i < Math.max(aParts.length, bParts.length); i++) {
			const aVal = aParts[i] || 0;
			const bVal = bParts[i] || 0;
			if (aVal !== bVal) return bVal - aVal;
		}
		return 0;
	});
	if (sortedVersions.length === 0) {
		throw new Error(
			`No versions found for package ${packageName} with major version ${majorVersion}`
		);
	}
	const latestVersion = sortedVersions[0];

	const latestRes = await fetch(
		`${REGISTRY_URL}${packageName}/${latestVersion}`
	);
	const latestMeta = await latestRes.json();
	return latestMeta;
}

type NodePackageMeta = {
	name: string;
	version: string;
	dist: {
		tarball: string;
	};
	dependencies: { [key: string]: string };
};

export async function bootstrap(
	cfg: Partial<ServerBootstrapOptions> = {}
): Promise<{
	routeRequest: typeof routeRequest;
	routeUpgrade: typeof routeUpgrade;
}> {
	config = {
		...defaultConfig,
		...cfg,
		downloadedFilesDir: join(bootstrapRoot, ".downloads") + "/",
	} as ServerBootstrapOptions;

	const downloadedControllerVersion =
		await getDownloadedPackageVersion("controller");
	if (downloadedControllerVersion) {
		console.log(
			`Found downloaded Scramjet Controller version: ${downloadedControllerVersion}`
		);
	}

	if (config.transport === "epoxy") {
		const epoxyMeta = await findLatestVersionOfPackage(
			EPOXY_TRANSPORT_PACKAGE_NAME,
			EPOXY_TRANSPORT_PINNED_MAJOR_VERSION
		);
		await unpack(epoxyMeta.dist.tarball, "epoxy-transport");
		console.log(`Using Epoxy Transport version: ${epoxyMeta.version}`);
	} else if (config.transport === "libcurl") {
		const libcurlMeta = await findLatestVersionOfPackage(
			LIBCURL_TRANSPORT_PACKAGE_NAME,
			LIBCURL_TRANSPORT_PINNED_MAJOR_VERSION
		);
		await unpack(libcurlMeta.dist.tarball, "libcurl-transport");
		console.log(`Using libcurl Transport version: ${libcurlMeta.version}`);
	} else if (config.transport === "webtransport") {
		console.log(
			"Using WebTransport (QUIC) — requires a QUIC-terminating front end (Cloudflare/NGINX-quiche/Caddy)."
		);
	} else if (config.transport === "impersonate-wasm") {
		console.log(
			"Using Impersonate (BoringSSL curl) WASM — the WASM bundle must be served from the client."
		);
	} else if (config.transport === "auto" || config.transport === "bare") {
		console.log(
			`Using ${config.transport} transport — client will auto-probe or use bare TCP.`
		);
	} else {
		throw new Error(`Unknown transport option: ${config.transport}`);
	}

	const controllerMeta = await findLatestVersionOfPackage(
		SCRAMJET_CONTROLLER_PACKAGE_NAME,
		SCRAMJET_CONTROLLER_PINNED_MAJOR_VERSION
	);

	if (downloadedControllerVersion === controllerMeta.version) {
		console.log(
			`Scramjet Controller is up to date (version: ${downloadedControllerVersion}), skipping download.`
		);
	} else {
		await updateScramjet(controllerMeta);
		console.log(
			`Downloaded Scramjet Controller version: ${controllerMeta.version}`
		);
	}

	const downloadedUtilsVersion =
		await getDownloadedPackageVersion("scramjet-utils");
	const utilsMeta = await findLatestVersionOfPackage(
		SCRAMJET_UTILS_PACKAGE_NAME,
		SCRAMJET_UTILS_PINNED_MAJOR_VERSION
	);
	if (downloadedUtilsVersion === utilsMeta.version) {
		console.log(
			`Scramjet Utils is up to date (version: ${downloadedUtilsVersion}), skipping download.`
		);
	} else {
		await unpack(utilsMeta.dist.tarball, "scramjet-utils");
		console.log(`Downloaded Scramjet Utils version: ${utilsMeta.version}`);
	}

	if (config.proxyPool && config.proxyPool.proxies.length > 0) {
		console.log(
			`Initializing proxy pool with ${config.proxyPool.proxies.length} proxies across ${new Set(config.proxyPool.proxies.map((p) => p.region)).size} regions`
		);
		const pool = new ProxyPool(config.proxyPool);
		proxyFactory = new ProxySocketFactory(pool);
	} else {
		proxyFactory = null;
	}

	return {
		routeRequest,
		routeUpgrade,
	};
}
