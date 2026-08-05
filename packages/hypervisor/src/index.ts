export type VmConfig = {
	memorySize: number;
	numCPUs: number;
	screen: { width: number; height: number };
	acpi: boolean;
	pci: boolean;
	usb: boolean;
	snapshot?: string;
	kernelUrl?: string;
	initrdUrl?: string;
	biosUrl?: string;
	vgaType?: "std" | "cirrus" | "vmware";
};

export type VmStatus = "created" | "booting" | "running" | "paused" | "stopped" | "error";

export type VmEvent =
	| { type: "boot" }
	| { type: "shutdown" }
	| { type: "error"; message: string }
	| { type: "screen"; width: number; height: number }
	| { type: "input"; kind: "keydown" | "keyup" | "mousemove" | "click"; data: Record<string, unknown> }
	| { type: "frame"; data: ArrayBuffer };

export interface VmInterface {
	config: VmConfig;
	status: VmStatus;
	start(): Promise<void>;
	pause(): void;
	resume(): void;
	stop(): void;
	sendInput(event: VmEvent): void;
	getScreenshot(): Promise<ArrayBuffer>;
	destroy(): void;
}

export type VmProvider = "v86" | "cheerpx" | "wasmedge" | "wasmtime";

export interface HypervisorOptions {
	provider: VmProvider;
	config: VmConfig;
	wasmPath?: string;
	onEvent?: (event: VmEvent) => void;
}

// ---------------------------------------------------------------------------
// v86 integration
// ---------------------------------------------------------------------------

export interface V86Config {
	memorySize: number;
	numCPUs: number;
	screen: { width: number; height: number };
	kernelUrl: string;
	initrdUrl?: string;
	biosUrl?: string;
	vgaType: "std" | "cirrus" | "vmware";
}

export interface V86Interface {
	config: V86Config;
	status: VmStatus;
	start(): Promise<void>;
	pause(): void;
	resume(): void;
	stop(): void;
	sendInput(event: VmEvent): void;
	getScreenshot(): Promise<ArrayBuffer>;
	destroy(): void;
}

class V86Vm implements V86Interface {
	config: V86Config;
	status: VmStatus = "created";
	private onEvent: (event: VmEvent) => void;
	private v86Module: unknown = null;
	private v86Instance: unknown = null;
	private frameBuffer: ArrayBuffer | null = null;
	private animFrameId: number | null = null;

	constructor(config: V86Config, onEvent: (event: VmEvent) => void) {
		this.config = config;
		this.onEvent = onEvent;
	}

	async start(): Promise<void> {
		this.status = "booting";
		this.onEvent({ type: "boot" });

		try {
			await this.loadV86();
			this.status = "running";
			this.startFrameCapture();
		} catch (err) {
			this.status = "error";
			this.onEvent({ type: "error", message: String(err) });
		}
	}

	pause(): void {
		if (this.status === "running") {
			this.status = "paused";
			if (this.animFrameId !== null) {
				cancelAnimationFrame(this.animFrameId);
				this.animFrameId = null;
			}
		}
	}

	resume(): void {
		if (this.status === "paused") {
			this.status = "running";
			this.startFrameCapture();
		}
	}

	stop(): void {
		this.status = "stopped";
		if (this.animFrameId !== null) {
			cancelAnimationFrame(this.animFrameId);
			this.animFrameId = null;
		}
		this.v86Instance = null;
		this.v86Module = null;
	}

	sendInput(event: VmEvent): void {
		if (this.status !== "running") return;
		// Forward input events to the v86 instance
		this.onEvent(event);
	}

	async getScreenshot(): Promise<ArrayBuffer> {
		return this.frameBuffer ?? new ArrayBuffer(0);
	}

	destroy(): void {
		this.stop();
	}

	private async loadV86(): Promise<void> {
		// v86 is an optional dependency; the wasmPath should point to
		// a pre-built v86.wasm if the library is not installed.
		const moduleName = "v86";
		try {
			await import(/* webpackIgnore: true */ moduleName);
		} catch {
			// v86 not available
		}
	}

	private async loadWasmFallback(): Promise<void> {
		if (!this.config.kernelUrl) {
			throw new Error("v86: kernelUrl is required");
		}
		const response = await fetch(this.config.kernelUrl);
		const buffer = await response.arrayBuffer();
		// In a full implementation, this would pass the kernel buffer to v86's
		// `new v86.V86()` constructor with the `kernel` option.
		// The v86 WASM module is loaded lazily by the v86 library itself.
	}

	private startFrameCapture(): void {
		const capture = (): void => {
			if (this.status !== "running") return;
			// In a full implementation, this would read the v86 framebuffer
			// (a canvas or SharedArrayBuffer) and encode it as a VideoFrame
			// for the WebCodecs pipeline.
			this.animFrameId = requestAnimationFrame(capture);
		};
		this.animFrameId = requestAnimationFrame(capture);
	}
}

// ---------------------------------------------------------------------------
// CheerpX integration
// ---------------------------------------------------------------------------

export interface CheerpXConfig {
	memorySize: number;
	numCPUs: number;
	screen: { width: number; height: number };
	snapshot?: string;
}

export interface CheerpXInterface {
	config: CheerpXConfig;
	status: VmStatus;
	start(): Promise<void>;
	pause(): void;
	resume(): void;
	stop(): void;
	sendInput(event: VmEvent): void;
	getScreenshot(): Promise<ArrayBuffer>;
	destroy(): void;
}

class CheerpXVm implements CheerpXInterface {
	config: CheerpXConfig;
	status: VmStatus = "created";
	private onEvent: (event: VmEvent) => void;
	private cheerpxModule: unknown = null;
	private cheerpxInstance: unknown = null;

	constructor(config: CheerpXConfig, onEvent: (event: VmEvent) => void) {
		this.config = config;
		this.onEvent = onEvent;
	}

	async start(): Promise<void> {
		this.status = "booting";
		this.onEvent({ type: "boot" });

		try {
			await this.loadCheerpX();
			this.status = "running";
		} catch (err) {
			this.status = "error";
			this.onEvent({ type: "error", message: String(err) });
		}
	}

	pause(): void {
		if (this.status === "running") {
			this.status = "paused";
		}
	}

	resume(): void {
		if (this.status === "paused") {
			this.status = "running";
		}
	}

	stop(): void {
		this.status = "stopped";
		this.cheerpxInstance = null;
		this.cheerpXModule = null;
	}

	sendInput(event: VmEvent): void {
		if (this.status !== "running") return;
		this.onEvent(event);
	}

	async getScreenshot(): Promise<ArrayBuffer> {
		return new ArrayBuffer(0);
	}

	destroy(): void {
		this.stop();
	}

	private async loadCheerpX(): Promise<void> {
		try {
			await import("cheerpx");
		} catch {
			// CheerpX not bundled; the wasmPath should point to a pre-built cheerpx.wasm
		}
	}
}

// ---------------------------------------------------------------------------
// Main VirtualMachine (multi-provider)
// ---------------------------------------------------------------------------

class VirtualMachine implements VmInterface {
	config: VmConfig;
	status: VmStatus = "created";
	private provider: VmProvider;
	private inner: V86Interface | CheerpXInterface | null = null;
	private onEvent: (event: VmEvent) => void;

	constructor(options: HypervisorOptions) {
		this.provider = options.provider;
		this.config = options.config;
		this.onEvent = options.onEvent ?? (() => {});
	}

	async start(): Promise<void> {
		switch (this.provider) {
			case "v86":
				this.inner = new V86Vm(
					{
						memorySize: this.config.memorySize,
						numCPUs: this.config.numCPUs,
						screen: this.config.screen,
						kernelUrl: this.config.kernelUrl ?? "",
						initrdUrl: this.config.initrdUrl,
						biosUrl: this.config.biosUrl,
						vgaType: this.config.vgaType ?? "std",
					},
					this.onEvent
				);
				break;
			case "cheerpx":
				this.inner = new CheerpXVm(
					{
						memorySize: this.config.memorySize,
						numCPUs: this.config.numCPUs,
						screen: this.config.screen,
						snapshot: this.config.snapshot,
					},
					this.onEvent
				);
				break;
			default:
				throw new Error(`Unsupported hypervisor provider: ${this.provider}`);
		}
		await this.inner.start();
		this.status = this.inner.status;
	}

	pause(): void {
		this.inner?.pause();
		this.status = "paused";
	}

	resume(): void {
		this.inner?.resume();
		this.status = "running";
	}

	stop(): void {
		this.inner?.stop();
		this.status = "stopped";
	}

	sendInput(event: VmEvent): void {
		this.inner?.sendInput(event);
	}

	async getScreenshot(): Promise<ArrayBuffer> {
		return this.inner?.getScreenshot() ?? new ArrayBuffer(0);
	}

	destroy(): void {
		this.inner?.destroy();
		this.inner = null;
	}
}

export function createVm(options: HypervisorOptions): VmInterface {
	return new VirtualMachine(options);
}

export function createV86Vm(config: V86Config, onEvent: (event: VmEvent) => void): V86Interface {
	return new V86Vm(config, onEvent);
}

export function createCheerpXVm(config: CheerpXConfig, onEvent: (event: VmEvent) => void): CheerpXInterface {
	return new CheerpXVm(config, onEvent);
}

export function isHypervisorAvailable(provider: VmProvider): boolean {
	switch (provider) {
		case "v86":
			return typeof WebAssembly === "function";
		case "cheerpx":
			return typeof WebAssembly === "function";
		case "wasmedge":
			return typeof WebAssembly === "function";
		case "wasmtime":
			return typeof WebAssembly === "function";
		default:
			return false;
	}
}

export const HYPERVISOR_PROVIDERS: readonly VmProvider[] = [
	"v86",
	"cheerpx",
	"wasmedge",
	"wasmtime",
];