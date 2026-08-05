import { ScramjetClient } from "@client/index";
import { hashString, mulberry32, seededPick } from "@client/helpers";
import { profileByName } from "@/fetch/clienthints";

// WebGPU fingerprinting: bot detectors are moving from WebGL to WebGPU
// because the adapter exposes hardware-level identity:
//
//   - `GPUAdapter.limits` (maxBindGroups, maxComputeWorkgroupSize, ...)
//     encodes the exact GPU/driver generation — the same shader run on
//     different hardware hits different limits, and probes hash the limits
//     table to fingerprint the machine.
//   - `requestAdapterInfo()` reports vendor/architecture/device strings.
//   - shader-compilation timing (createShaderModule + getCompilationInfo)
//     correlates with hardware; the `normalizeTiming` flag masks the timing
//     side, this hook masks the value side.
//
// When `spoofWebGpu` is enabled we replace both surfaces with a deterministic
// per-session "GPU tier" — plausible limits + a consistent vendor string —
// so the reported GPU never matches the real device but still forms a
// coherent, usable environment (the page's shaders still compile).

export function enabled(client: ScramjetClient): boolean {
	return client.flagEnabled("spoofWebGpu");
}

// ---------------------------------------------------------------------------
// Deterministic GPU tiers. Each tier is a complete, mutually-consistent set
// of limits (no "Frankenstein GPU": tier 1 always pairs with its own vendor
// string and its own bounds). All values are real-world Chrome values.
// ---------------------------------------------------------------------------

const GPU_TIERS: ReadonlyArray<{
	vendor: string;
	architecture: string;
	device: string;
	description: string;
	limits: Record<string, number>;
}> = [
	{
		// Mid-range NVIDIA-class discrete GPU.
		vendor: "Google Inc. (NVIDIA)",
		architecture: "nvidia",
		device: "Generic NVIDIA",
		description: "ANGLE (NVIDIA, Generic NVIDIA Direct3D11)",
		limits: {
			maxTextureDimension1D: 16384,
			maxTextureDimension2D: 16384,
			maxTextureDimension3D: 2048,
			maxTextureArrayLayers: 256,
			maxBindGroups: 4,
			maxBindingsPerBindGroup: 1000,
			maxDynamicUniformBuffersPerPipelineLayout: 8,
			maxDynamicStorageBuffersPerPipelineLayout: 4,
			maxSampledTexturesPerShaderStage: 16,
			maxSamplersPerShaderStage: 16,
			maxStorageBuffersPerShaderStage: 8,
			maxStorageTexturesPerShaderStage: 4,
			maxUniformBuffersPerShaderStage: 12,
			maxUniformBufferBindingSize: 65536,
			maxStorageBufferBindingSize: 2147483647,
			minUniformBufferOffsetAlignment: 256,
			minStorageBufferOffsetAlignment: 16,
			maxVertexBuffers: 16,
			maxBufferSize: 268435456,
			maxVertexAttributes: 16,
			maxVertexBufferArrayStride: 2048,
			maxInterStageShaderComponents: 60,
			maxInterStageShaderVariables: 16,
			maxColorAttachments: 8,
			maxColorAttachmentBytesPerSample: 32,
			maxComputeWorkgroupStorageSize: 16384,
			maxComputeInvocationsPerWorkgroup: 256,
			maxComputeWorkgroupSizeX: 1024,
			maxComputeWorkgroupSizeY: 1024,
			maxComputeWorkgroupSizeZ: 64,
			maxComputeWorkgroupsPerDimension: 65535,
		},
	},
	{
		// Integrated Intel-class GPU.
		vendor: "Google Inc. (Intel)",
		architecture: "intel",
		device: "Generic Intel",
		description: "ANGLE (Intel, Generic Intel Direct3D11)",
		limits: {
			maxTextureDimension1D: 8192,
			maxTextureDimension2D: 8192,
			maxTextureDimension3D: 2048,
			maxTextureArrayLayers: 256,
			maxBindGroups: 4,
			maxBindingsPerBindGroup: 1000,
			maxDynamicUniformBuffersPerPipelineLayout: 8,
			maxDynamicStorageBuffersPerPipelineLayout: 4,
			maxSampledTexturesPerShaderStage: 16,
			maxSamplersPerShaderStage: 16,
			maxStorageBuffersPerShaderStage: 8,
			maxStorageTexturesPerShaderStage: 4,
			maxUniformBuffersPerShaderStage: 12,
			maxUniformBufferBindingSize: 65536,
			maxStorageBufferBindingSize: 134217728,
			minUniformBufferOffsetAlignment: 256,
			minStorageBufferOffsetAlignment: 16,
			maxVertexBuffers: 16,
			maxBufferSize: 134217728,
			maxVertexAttributes: 16,
			maxVertexBufferArrayStride: 2048,
			maxInterStageShaderComponents: 60,
			maxInterStageShaderVariables: 16,
			maxColorAttachments: 8,
			maxColorAttachmentBytesPerSample: 32,
			maxComputeWorkgroupStorageSize: 16384,
			maxComputeInvocationsPerWorkgroup: 256,
			maxComputeWorkgroupSizeX: 256,
			maxComputeWorkgroupSizeY: 256,
			maxComputeWorkgroupSizeZ: 64,
			maxComputeWorkgroupsPerDimension: 65535,
		},
	},
	{
		// High-end AMD-class discrete GPU.
		vendor: "Google Inc. (AMD)",
		architecture: "amd",
		device: "Generic AMD",
		description: "ANGLE (AMD, Generic AMD Direct3D11)",
		limits: {
			maxTextureDimension1D: 16384,
			maxTextureDimension2D: 16384,
			maxTextureDimension3D: 2048,
			maxTextureArrayLayers: 256,
			maxBindGroups: 4,
			maxBindingsPerBindGroup: 1000,
			maxDynamicUniformBuffersPerPipelineLayout: 8,
			maxDynamicStorageBuffersPerPipelineLayout: 4,
			maxSampledTexturesPerShaderStage: 16,
			maxSamplersPerShaderStage: 16,
			maxStorageBuffersPerShaderStage: 8,
			maxStorageTexturesPerShaderStage: 4,
			maxUniformBuffersPerShaderStage: 12,
			maxUniformBufferBindingSize: 65536,
			maxStorageBufferBindingSize: 2147483647,
			minUniformBufferOffsetAlignment: 256,
			minStorageBufferOffsetAlignment: 16,
			maxVertexBuffers: 16,
			maxBufferSize: 268435456,
			maxVertexAttributes: 16,
			maxVertexBufferArrayStride: 2048,
			maxInterStageShaderComponents: 64,
			maxInterStageShaderVariables: 16,
			maxColorAttachments: 8,
			maxColorAttachmentBytesPerSample: 32,
			maxComputeWorkgroupStorageSize: 32768,
			maxComputeInvocationsPerWorkgroup: 256,
			maxComputeWorkgroupSizeX: 1024,
			maxComputeWorkgroupSizeY: 1024,
			maxComputeWorkgroupSizeZ: 64,
			maxComputeWorkgroupsPerDimension: 65535,
		},
	},
];

// Limits that must never change across tiers — they're part of the WebGPU
// spec's minimum guarantees and spoofing them differently would make the
// limits table self-contradictory.
const PINNED_LIMITS: Record<string, number> = {
	maxBindGroups: 4,
	maxDynamicUniformBuffersPerPipelineLayout: 8,
	maxDynamicStorageBuffersPerPipelineLayout: 4,
	maxVertexAttributes: 16,
	maxVertexBuffers: 16,
	maxInterStageShaderVariables: 16,
	maxColorAttachments: 8,
	maxComputeWorkgroupsPerDimension: 65535,
};

export default function (client: ScramjetClient) {
	// Derive a stable GPU tier from the session seed so the same identity
	// always reports the same GPU (critical: changing GPU mid-session is
	// itself a fingerprinting signal).
	const seed = hashString(
		String(client.config.fingerprintSeed ?? "") + "|gpu"
	);
	const rng = mulberry32(seed);
	const configuredProfile = client.config.browserProfile
		? profileByName(client.config.browserProfile)
		: null;

	// A Browser Profile pins vendor/renderer strings for WebGL; reuse the
	// same vendor so the WebGL and WebGPU surfaces agree with each other.
	let tier = seededPick(rng, GPU_TIERS);
	if (configuredProfile?.webglVendor) {
		const vendor = configuredProfile.webglVendor.toLowerCase();
		if (vendor.includes("intel")) tier = GPU_TIERS[1];
		else if (vendor.includes("nvidia")) tier = GPU_TIERS[0];
		else if (vendor.includes("amd")) tier = GPU_TIERS[2];
	}

	// Older WebGPU drafts used getSupportedLimits(); harmless to hook.
	const spoofedLimits = (real: Record<string, unknown> | null) => {
		if (!real || typeof real !== "object") return real;
		// Return a plain object: reads go through the proxy below, writes are
		// impossible, and structuredClone (which fingerprinters use on
		// limits) serializes it perfectly.
		return new Proxy(real as Record<string, unknown>, {
			get(target, prop, receiver) {
				const key = String(prop);
				if (key in PINNED_LIMITS) return PINNED_LIMITS[key];
				if (key in tier.limits) return tier.limits[key];
				return Reflect.get(target, prop, receiver);
			},
			has(target, prop) {
				return (
					String(prop) in tier.limits || Reflect.has(target, prop)
				);
			},
			ownKeys(target) {
				const keys = new Set(Reflect.ownKeys(target).map(String));
				for (const k of Object.keys(tier.limits)) keys.add(k);
				return [...keys];
			},
			getOwnPropertyDescriptor(target, prop) {
				const key = String(prop);
				if (key in tier.limits) {
					return {
						configurable: true,
						enumerable: true,
						writable: false,
						value: tier.limits[key],
					};
				}
				return Reflect.getOwnPropertyDescriptor(target, prop);
			},
		});
	};

	const wrapAdapterInfo = (real: unknown) => {
		if (!real || typeof real !== "object") return real;
		return new Proxy(real as Record<string, unknown>, {
			get(target, prop) {
				const key = String(prop);
				if (key === "vendor") return tier.vendor;
				if (key === "architecture") return tier.architecture;
				if (key === "device") return tier.device;
				if (key === "description") return tier.description;
				return Reflect.get(target, prop);
			},
		});
	};

	const wrapAdapter = (adapter: any): any => {
		if (!adapter || typeof adapter !== "object") return adapter;
		return new Proxy(adapter, {
			get(target, prop, receiver) {
				const key = String(prop);
				if (key === "limits") return spoofedLimits(target.limits);
				if (key === "requestAdapterInfo") {
					const fn = target.requestAdapterInfo.bind(target);
					return async () => wrapAdapterInfo(await fn());
				}
				if (key === "requestDevice") {
					const fn = target.requestDevice.bind(target);
					return async (descriptor?: unknown) =>
						wrapDevice(await fn(descriptor));
				}
				if (key === "getSupportedLimits") {
					const fn = target.getSupportedLimits.bind(target);
					return () => spoofedLimits(fn());
				}
				return Reflect.get(target, prop, receiver);
			},
		});
	};

	const wrapDevice = (device: any): any => {
		if (!device || typeof device !== "object") return device;
		return new Proxy(device, {
			get(target, prop, receiver) {
				const key = String(prop);
				if (key === "limits") return spoofedLimits(target.limits);
				return Reflect.get(target, prop, receiver);
			},
		});
	};

	client.Proxy("GPU.prototype.requestAdapter", {
		apply(ctx) {
			const result = ctx.call();
			if (result && typeof result.then === "function") {
				return result.then((adapter: unknown) => wrapAdapter(adapter));
			}
			return wrapAdapter(result);
		},
	});

	// Fallback for engines that expose the adapter directly on navigator.gpu
	// (very old draft API). If the property exists, wrap it the same way.
	client.Trap("navigator.gpu", {
		get(ctx) {
			const gpu = ctx.get();
			if (gpu && typeof gpu === "object") {
				return new Proxy(gpu as Record<string, unknown>, {
					get(target, prop, receiver) {
						const key = String(prop);
						if (key === "requestAdapter") {
							const fn = (target as any).requestAdapter.bind(target);
							return (options?: unknown) =>
								Promise.resolve(fn(options)).then((adapter: unknown) =>
									wrapAdapter(adapter)
								);
						}
						return Reflect.get(target, prop, receiver);
					},
				});
			}
			return gpu;
		},
	});
}
