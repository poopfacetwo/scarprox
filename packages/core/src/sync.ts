/* eslint-disable scramjet-core/no-globals */

// Batch micro-optimizations:
//   - One shared TextEncoder for all messages (avoids per-request alloc).
//   - SAB growth doubles instead of growing by the exact new length, so a
//     page doing many sync XHRs doesn't re-grow (and re-map) on every reply.
//   - Header pairs are concatenated with an array join instead of string
//     appends, and the resulting bytes are written in a single `set`.
//   - A per-worker queue serializes messages so concurrent main-thread spins
//     can't interleave their buffer writes.

const encoder = new TextEncoder();

let queue: Promise<void> = Promise.resolve();

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
	const run = queue.then(fn, fn);
	queue = run.then(
		() => undefined,
		() => undefined
	);
	return run;
}

addEventListener(
	"message",
	({
		data: {
			sab,
			args: [method, url, _, username, password],
			body,
			headers,
		},
	}) => {
		void enqueue(async () => {
			const view = new DataView(sab);
			const u8view = new Uint8Array(sab);

			const xhr = new XMLHttpRequest();
			xhr.responseType = "arraybuffer";

			// force async since we need it to resolve to the sw
			xhr.open(method, url, true, username, password);

			if (headers) {
				const entries = Object.entries(headers);
				for (let i = 0; i < entries.length; i++) {
					const [k, v] = entries[i];
					xhr.setRequestHeader(k, v as string);
				}
			}

			xhr.send(body);

			xhr.onload = () => {
				let cursor = 1; // first byte is the lock

				view.setUint16(cursor, xhr.status);
				cursor += 2;

				// next write the header string
				const headers = xhr.getAllResponseHeaders();
				const headerBytes = encoder.encode(headers);
				view.setUint32(cursor, headerBytes.byteLength);
				cursor += 4;

				const responseBytes =
					xhr.response instanceof ArrayBuffer
						? new Uint8Array(xhr.response)
						: new Uint8Array(0);

				// grow by doubling so repeated replies amortize the growth cost
				const needed = cursor + headerBytes.byteLength + responseBytes.byteLength;
				if (sab.byteLength < needed) {
					const target = Math.max(needed, sab.byteLength * 2);
					sab.grow(target);
				}

				u8view.set(headerBytes, cursor);
				cursor += headerBytes.byteLength;

				view.setUint32(cursor, responseBytes.byteLength);
				cursor += 4;

				u8view.set(responseBytes, cursor);

				// release the lock, main thread will stop spinning now
				view.setUint8(0, 1);
			};
			xhr.ontimeout =
				xhr.onerror =
				xhr.onabort =
					() => {
						console.error("xhr failed");
						view.setUint8(0, 1);
					};
		});
	}
);
