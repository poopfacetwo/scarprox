import { createProxySocket } from "./proxy-agent.ts";
import type { ProxySocket, ProxyProtocol } from "./proxy-agent.ts";
import type { ProxyConfig, ProxyPoolConfig, GeoRoutingRule, ProxyGeoTag } from "./common.ts";
import { metrics } from "./metrics.ts";

const PROXY_PROTOCOLS = ["socks5", "http"] as const;

function isProxyProtocol(v: string): v is ProxyProtocol {
	return PROXY_PROTOCOLS.includes(v as ProxyProtocol);
}

interface PoolEntry {
	config: ProxyConfig;
	protocol: ProxyProtocol;
	currentWeight: number;
	fails: number;
}

export class ProxyPool {
	private entries: PoolEntry[] = [];
	private routing: GeoRoutingRule[] = [];
	private defaultRegion: ProxyGeoTag | null = null;
	private rotateOnRequest: boolean;
	private roundRobinCounters: Map<ProxyGeoTag, number> = new Map();
	private healthCheckTimer: ReturnType<typeof setInterval> | null = null;
	private log: (msg: string) => void;

	constructor(config: ProxyPoolConfig) {
		this.routing = config.routing || [];
		this.defaultRegion = config.defaultRegion || null;
		this.rotateOnRequest = config.rotateOnRequest ?? true;
		this.log = (msg: string) => console.log(`[proxy-pool] ${msg}`);

		for (const proxy of config.proxies) {
			const protocol = (proxy as any).protocol || "socks5";
			this.entries.push({
				config: proxy,
				protocol: isProxyProtocol(protocol) ? protocol : "socks5",
				currentWeight: proxy.weight || 1,
				fails: 0,
			});
			this.log(`Registered proxy ${proxy.host}:${proxy.port} (${protocol}) in region "${proxy.region}"`);
		}

		if (config.healthCheckInterval && config.healthCheckInterval > 0) {
			this.healthCheckTimer = setInterval(
				() => this.healthCheck(),
				config.healthCheckInterval
			);
		}
	}

	destroy() {
		if (this.healthCheckTimer) {
			clearInterval(this.healthCheckTimer);
			this.healthCheckTimer = null;
		}
	}

	getRegionForTarget(targetHost: string): ProxyGeoTag {
		for (const rule of this.routing) {
			if (rule.domains) {
				for (const pattern of rule.domains) {
					if (this.matchDomain(targetHost, pattern)) {
						return rule.region;
					}
				}
			}
			if (rule.fallback) {
				return rule.region;
			}
		}
		return this.defaultRegion || "default";
	}

	private matchDomain(host: string, pattern: string): boolean {
		if (pattern.startsWith("*.")) {
			const suffix = pattern.slice(1);
			return host.endsWith(suffix);
		}
		if (pattern.startsWith("*")) {
			const suffix = pattern.slice(1);
			return host.endsWith(suffix);
		}
		return host === pattern;
	}

	private getProxiesForRegion(region: ProxyGeoTag): PoolEntry[] {
		return this.entries.filter((e) => e.config.region === region);
	}

	selectProxy(targetHost: string, targetPort: number): PoolEntry | null {
		const region = this.getRegionForTarget(targetHost);
		const candidates = this.getProxiesForRegion(region);

		if (candidates.length === 0) {
			if (this.defaultRegion && region !== this.defaultRegion) {
				const fallback = this.getProxiesForRegion(this.defaultRegion);
				if (fallback.length > 0) {
					this.log(`No proxies for region "${region}", falling back to default "${this.defaultRegion}" for ${targetHost}`);
					return this.selectFromCandidates(fallback);
				}
			}
			if (this.entries.length > 0) {
				this.log(`No proxies for region "${region}", using any available proxy for ${targetHost}`);
				return this.selectFromCandidates(this.entries);
			}
			return null;
		}

		return this.selectFromCandidates(candidates);
	}

	private selectFromCandidates(candidates: PoolEntry[]): PoolEntry {
		if (candidates.length === 1) {
			return candidates[0];
		}

		if (this.rotateOnRequest) {
			const region = candidates[0].config.region;
			const counter = this.roundRobinCounters.get(region) || 0;
			const idx = counter % candidates.length;
			this.roundRobinCounters.set(region, counter + 1);
			return candidates[idx];
		}

		return candidates[0];
	}

	async healthCheck() {
		for (const entry of this.entries) {
			try {
				const socket = createProxySocket(
					"example.com",
					80,
					entry.config.host,
					entry.config.port,
					entry.protocol,
					entry.config.username,
					entry.config.password
				);
				await socket.connect();
				socket.close();
				if (entry.fails > 0) {
					this.log(`Proxy ${entry.config.host}:${entry.config.port} recovered`);
					metrics.proxyRecovered++;
				}
				entry.fails = 0;
			} catch {
				entry.fails++;
				metrics.proxyHealthFailures++;
				if (entry.fails === 1) {
					this.log(`Proxy ${entry.config.host}:${entry.config.port} health check failed`);
				}
			}
		}
	}
}

export class ProxySocketFactory {
	private pool: ProxyPool;

	constructor(pool: ProxyPool) {
		this.pool = pool;
	}

	createSocket(targetHost: string, targetPort: number): ProxySocket | null {
		const entry = this.pool.selectProxy(targetHost, targetPort);
		if (!entry) {
			metrics.proxyDirect++;
			console.log(`[proxy] No proxy available for ${targetHost}:${targetPort}, using direct connection`);
			return null;
		}
		metrics.proxyRouted++;

		const selectedProxy = `${entry.config.host}:${entry.config.port} (${entry.protocol}, region: ${entry.config.region})`;
		console.log(`[proxy] Routing ${targetHost}:${targetPort} -> ${selectedProxy}`);

		return createProxySocket(
			targetHost,
			targetPort,
			entry.config.host,
			entry.config.port,
			entry.protocol,
			entry.config.username,
			entry.config.password
		);
	}
}

export class WispProxyTCPSocket {
	hostname: string;
	port: number;
	private factory: ProxySocketFactory;
	private inner: ProxySocket | null = null;

	constructor(hostname: string, port: number, factory: ProxySocketFactory) {
		this.hostname = hostname;
		this.port = port;
		this.factory = factory;
	}

	async connect(): Promise<void> {
		const socket = this.factory.createSocket(this.hostname, this.port);
		if (!socket) {
			throw new Error(`No proxy available for ${this.hostname}:${this.port}`);
		}
		this.inner = socket;
		await this.inner.connect();
	}

	async recv(): Promise<Buffer | null> {
		if (!this.inner) throw new Error("Socket not connected");
		return await this.inner.recv();
	}

	async send(data: Buffer): Promise<void> {
		if (!this.inner) throw new Error("Socket not connected");
		await this.inner.send(data);
	}

	close(): void {
		if (this.inner) {
			this.inner.close();
			this.inner = null;
		}
	}

	pause(): void {
		if (this.inner) this.inner.pause();
	}

	resume(): void {
		if (this.inner) this.inner.resume();
	}
}

export class WispProxyUDPSocket {
	hostname: string;
	port: number;

	constructor(hostname: string, port: number) {
		this.hostname = hostname;
		this.port = port;
	}

	async connect(): Promise<void> {
		throw new Error("UDP through proxy not implemented");
	}

	async recv(): Promise<Buffer | null> {
		return null;
	}

	async send(data: Buffer): Promise<void> {
		throw new Error("UDP through proxy not implemented");
	}

	close(): void {}

	pause(): void {}

	resume(): void {}
}
