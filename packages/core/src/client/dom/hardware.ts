import { ScramjetClient } from "@client/index";

// navigator.hardwareConcurrency / navigator.deviceMemory are classic
// fingerprinting vectors: they're stable across sessions and cheap to read,
// and they uniquely identify a machine with decent probability. When
// `spoofHardware` is enabled, report plausible middle-of-the-road values
// instead of the real ones so the page still gets a sane environment while
// the numbers stop being identifying.

const SPOOFED_HARDWARE_CONCURRENCY = 8;
const SPOOFED_DEVICE_MEMORY = 8;

export function enabled(client: ScramjetClient): boolean {
	return client.flagEnabled("spoofHardware");
}

export default function (client: ScramjetClient) {
	client.Trap("navigator.hardwareConcurrency", {
		get() {
			return SPOOFED_HARDWARE_CONCURRENCY;
		},
	});
	client.Trap("navigator.deviceMemory", {
		get() {
			return SPOOFED_DEVICE_MEMORY;
		},
	});
}
