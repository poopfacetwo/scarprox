import { css, type Component } from "dreamland/core";
import { controller, transportHealthState } from "..";
import { demoSettingsStore } from "../store";
import { requestsState } from "./RequestViewer";

// Structural copy of the SW stats payload (the controller package exposes it
// through the RPC types but not as a named export).
type SwStats = {
	assetCacheHits: number;
	assetCacheMisses: number;
	blocked: number;
	assetCacheEntries: number;
	tabs: number;
	inFlight: number;
};

type Aggregates = {
	count: number;
	avgDurationMs: number | null;
	avgTtfbMs: number | null;
	avgRewriteMs: number | null;
	errors: number;
	bytes: number;
};

const average = (values: number[]): number | null => {
	if (values.length === 0) return null;
	return Math.round(values.reduce((a, b) => a + b, 0) / values.length);
};

const computeAggregates = (requests: typeof requestsState.requests): Aggregates => {
	let bytes = 0;
	let errors = 0;
	const durations: number[] = [];
	const ttfb: number[] = [];
	const rewrites: number[] = [];
	for (const entry of requests) {
		if (entry.durationMs !== undefined) durations.push(entry.durationMs);
		if (entry.ttfbMs !== undefined) ttfb.push(entry.ttfbMs);
		if (entry.rewriteMs !== undefined) rewrites.push(entry.rewriteMs);
		if (entry.responseBodySize !== undefined) bytes += entry.responseBodySize;
		if (entry.status !== undefined && entry.status >= 400) errors++;
	}
	return {
		count: requests.length,
		avgDurationMs: average(durations),
		avgTtfbMs: average(ttfb),
		avgRewriteMs: average(rewrites),
		errors,
		bytes,
	};
};

const formatMs = (value: number | null): string =>
	value === null ? "—" : `${value}ms`;

const formatBytes = (bytes: number): string => {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const formatMemory = (): string => {
	const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } })
		.memory;
	return memory ? formatBytes(memory.usedJSHeapSize) : "n/a";
};

const formatTime = (ts: number): string =>
	ts ? new Date(ts).toLocaleTimeString() : "—";

const PerformanceView: Component<
	{ active?: boolean },
	{
		swStats: SwStats | null;
		pollTimer?: number;
	},
	{}
> = function (cx) {
	this.swStats ??= null;
	this.pollTimer ??= undefined;

	const aggregates = use(requestsState.requests).map(computeAggregates);

	const pollStats = async () => {
		try {
			this.swStats = await controller.rpc.call("getStats", undefined);
		} catch {
			// controller not ready or SW restarted; next poll will recover
		}
	};

	cx.mount = async () => {
		await controller.wait();
		void pollStats();
		this.pollTimer = setInterval(() => {
			void pollStats();
		}, 2000) as unknown as number;
	};

	const cacheRatio = use(this.swStats).map((stats) => {
		if (!stats) return null;
		const total = stats.assetCacheHits + stats.assetCacheMisses;
		if (total === 0) return null;
		return ((stats.assetCacheHits / total) * 100).toFixed(1) + "%";
	});

	const transportStatus = use(transportHealthState.status).map((status) =>
		status === "healthy"
			? { label: "Healthy", cls: "ok" }
			: status === "degraded"
				? { label: "Degraded", cls: "warn" }
				: { label: "Unknown", cls: "idle" }
	);

	return (
		<div class="perf-view">
			<div class="perf-header">
				<h2>Performance</h2>
				<p>
					Live metrics for the current session. Cache statistics come from
					the service worker, request timings from the fetch pipeline.
				</p>
			</div>

			<div class="perf-section-title">Requests (last{" "}
				{use(demoSettingsStore.maxRequests).map(String)})
			</div>
			<div class="perf-grid">
				<div class="perf-card">
					<span class="perf-value">
						{aggregates.map((a) => String(a.count))}
					</span>
					<span class="perf-label">Total</span>
				</div>
				<div class="perf-card">
					<span class="perf-value">
						{aggregates.map((a) => formatMs(a.avgDurationMs))}
					</span>
					<span class="perf-label">Avg total time</span>
				</div>
				<div class="perf-card">
					<span class="perf-value">
						{aggregates.map((a) => formatMs(a.avgTtfbMs))}
					</span>
					<span class="perf-label">Avg time-to-first-byte</span>
				</div>
				<div class="perf-card">
					<span class="perf-value">
						{aggregates.map((a) => formatMs(a.avgRewriteMs))}
					</span>
					<span class="perf-label">Avg rewrite latency</span>
				</div>
				<div class="perf-card">
					<span class="perf-value">
						{aggregates.map((a) => String(a.errors))}
					</span>
					<span class="perf-label">Errors (4xx/5xx)</span>
				</div>
				<div class="perf-card">
					<span class="perf-value">
						{aggregates.map((a) => formatBytes(a.bytes))}
					</span>
					<span class="perf-label">Response bytes</span>
				</div>
			</div>

			<div class="perf-section-title">Service worker</div>
			<div class="perf-grid">
				<div class="perf-card">
					<span class="perf-value">{cacheRatio.map((r) => r ?? "—")}</span>
					<span class="perf-label">Asset cache hit ratio</span>
				</div>
				<div class="perf-card">
					<span class="perf-value">
						{use(this.swStats).map((s) =>
							s ? `${s.assetCacheHits} / ${s.assetCacheMisses}` : "—"
						)}
					</span>
					<span class="perf-label">Cache hits / misses</span>
				</div>
				<div class="perf-card">
					<span class="perf-value">
						{use(this.swStats).map((s) => s ? String(s.assetCacheEntries) : "—")}
					</span>
					<span class="perf-label">Cache entries</span>
				</div>
				<div class="perf-card">
					<span class="perf-value">
						{use(this.swStats).map((s) => s ? String(s.blocked) : "—")}
					</span>
					<span class="perf-label">Blocked requests</span>
				</div>
				<div class="perf-card">
					<span class="perf-value">
						{use(this.swStats).map((s) => s ? String(s.tabs) : "—")}
					</span>
					<span class="perf-label">Active tabs</span>
				</div>
				<div class="perf-card">
					<span class="perf-value">
						{use(this.swStats).map((s) => s ? String(s.inFlight) : "—")}
					</span>
					<span class="perf-label">In-flight requests</span>
				</div>
			</div>

			<div class="perf-section-title">Environment</div>
			<div class="perf-grid">
				<div class="perf-card">
					<span class="perf-value">{formatMemory()}</span>
					<span class="perf-label">Controller heap (estimate)</span>
				</div>
				<div class="perf-card">
					<span class="perf-value">
						{transportStatus.map((s) => (
							<span>
								<span class={`health-dot ${s.cls}`} />
								{s.label}
							</span>
						))}
					</span>
					<span class="perf-label">Transport</span>
				</div>
				<div class="perf-card">
					<span class="perf-value">
						{use(transportHealthState.checks).map((c) => String(c))}
						{" / "}
						{use(transportHealthState.failures).map((f) => String(f))}
					</span>
					<span class="perf-label">Health checks / failures</span>
				</div>
				<div class="perf-card">
					<span class="perf-value">
						{use(transportHealthState.lastChecked).map(formatTime)}
					</span>
					<span class="perf-label">Last check</span>
				</div>
				<div class="perf-card">
					<span class="perf-value">
						{use(transportHealthState.lastReconnect).map((ts) =>
							ts ? formatTime(ts) : "—"
						)}
					</span>
					<span class="perf-label">Last reconnect</span>
				</div>
				<div class="perf-card">
					<span class="perf-value">
						{use(demoSettingsStore.wispUrl).map(String)}
					</span>
					<span class="perf-label">Wisp server</span>
				</div>
			</div>
		</div>
	);
};

PerformanceView.style = css`
	:scope {
		flex: 1;
		min-width: 0;
		min-height: 0;
		padding: 16px;
		background: #0f0f0f;
		color: #e5e7eb;
		overflow: auto;
		font-family:
			system-ui,
			-apple-system,
			"Segoe UI",
			sans-serif;
		box-sizing: border-box;
	}

	.perf-header {
		margin-bottom: 16px;
		padding-bottom: 12px;
		border-bottom: 1px solid #222;
	}

	.perf-header h2 {
		margin: 0 0 6px;
		font-size: 1rem;
		font-weight: 600;
	}

	.perf-header p {
		margin: 0;
		color: #a8a8a8;
		line-height: 1.45;
		font-size: 0.84rem;
	}

	.perf-section-title {
		margin: 18px 0 8px;
		font-size: 0.8rem;
		font-weight: 600;
		color: #8f8f8f;
		text-transform: uppercase;
		letter-spacing: 0.04em;
	}

	.perf-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
		gap: 10px;
	}

	.perf-card {
		display: flex;
		flex-direction: column;
		gap: 4px;
		padding: 12px;
		border: 1px solid #2a2a2a;
		background: #111;
	}

	.perf-value {
		font-size: 1.05rem;
		font-weight: 600;
		display: inline-flex;
		align-items: center;
		gap: 6px;
		word-break: break-all;
	}

	.perf-label {
		color: #8f8f8f;
		font-size: 0.76rem;
	}

	.health-dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		display: inline-block;
	}

	.health-dot.ok {
		background: #3fb950;
	}

	.health-dot.warn {
		background: #d29922;
	}

	.health-dot.idle {
		background: #6f7680;
	}
`;

export default PerformanceView;
