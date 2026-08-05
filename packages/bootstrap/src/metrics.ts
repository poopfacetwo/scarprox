// Minimal Prometheus-format metrics for the bootstrap / dev servers.
//
// Self-hosters can point any Prometheus-compatible scraper (or just curl) at
// GET /metrics on the wisp server to watch tunnel health:
//
//   - http_requests_total          bootstrap HTTP requests served (by kind)
//   - wisp_connections_total       websocket upgrades handled by the tunnel
//   - wisp_connections_active      currently open tunnel connections (gauge)
//   - proxy_routed_total           upstream proxy pool selections
//   - proxy_direct_total           fallback to a direct connection
//   - proxy_health_failures_total  proxy health-check failures
//   - process_start_time_seconds   server uptime
//   - process_memory_bytes         rss/heap usage (gauge, by area)
//
// The counters are plain numbers; nothing here depends on a framework, so it
// works from both the standalone dev server and embedded bootstrap mounts.

import type http from "http";

export const metrics = {
	requests: {
		sw: 0,
		init: 0,
		file: 0,
		impersonate: 0,
		http3: 0,
		other: 0,
	},
	wispConnectionsTotal: 0,
	wispConnectionsActive: 0,
	proxyRouted: 0,
	proxyDirect: 0,
	proxyHealthFailures: 0,
	proxyRecovered: 0,
	startTime: Date.now(),
};

function counter(name: string, help: string, labels: Record<string, string>, value: number): string {
	const labelStr = Object.entries(labels)
		.map(([k, v]) => `${k}="${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`)
		.join(",");
	return `# HELP ${name} ${help}\n# TYPE ${name} counter\n${name}{${labelStr}} ${value}\n`;
}

function gauge(name: string, help: string, labels: Record<string, string>, value: number): string {
	const labelStr = Object.entries(labels)
		.map(([k, v]) => `${k}="${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`)
		.join(",");
	return `# HELP ${name} ${help}\n# TYPE ${name} gauge\n${name}{${labelStr}} ${value}\n`;
}

/** Render the full metrics payload in Prometheus text format. */
export function renderMetrics(): string {
	const mem = process.memoryUsage();
	const out: string[] = [];
	out.push(counter("http_requests_total", "Bootstrap HTTP requests served", { kind: "service-worker" }, metrics.requests.sw));
	out.push(counter("http_requests_total", "Bootstrap HTTP requests served", { kind: "bootstrap-init" }, metrics.requests.init));
	out.push(counter("http_requests_total", "Bootstrap HTTP requests served", { kind: "static-file" }, metrics.requests.file));
	out.push(counter("http_requests_total", "Bootstrap HTTP requests served", { kind: "other" }, metrics.requests.other));
	out.push(counter("wisp_connections_total", "WebSocket upgrades routed into the Wisp tunnel", {}, metrics.wispConnectionsTotal));
	out.push(gauge("wisp_connections_active", "Currently open Wisp tunnel connections", {}, metrics.wispConnectionsActive));
	out.push(counter("proxy_routed_total", "Connections routed through the upstream proxy pool", {}, metrics.proxyRouted));
	out.push(counter("proxy_direct_total", "Connections falling back to a direct connection", {}, metrics.proxyDirect));
	out.push(counter("proxy_health_failures_total", "Upstream proxy health-check failures", {}, metrics.proxyHealthFailures));
	out.push(counter("proxy_recovered_total", "Upstream proxies that recovered after failures", {}, metrics.proxyRecovered));
	out.push(gauge("process_start_time_seconds", "Server start time (unix epoch)", {}, Math.floor(metrics.startTime / 1000)));
	out.push(gauge("process_memory_bytes", "Process memory usage", { area: "rss" }, mem.rss));
	out.push(gauge("process_memory_bytes", "Process memory usage", { area: "heap" }, mem.heapUsed));
	return out.join("\n");
}

/** Handles a GET /metrics request; returns false when the path isn't ours. */
export function handleMetricsRequest(req: http.IncomingMessage, res: http.ServerResponse): boolean {
	if (!req.url || !req.url.startsWith("/metrics")) return false;
	res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
	res.end(renderMetrics());
	return true;
}
