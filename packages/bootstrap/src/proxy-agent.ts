import net from "node:net";

const SOCKS_VERSION = 0x05;
const RESERVED = 0x00;

const AUTH_METHODS = {
	NO_AUTH: 0x00,
	USERNAME_PASSWORD: 0x02,
	NO_ACCEPTABLE: 0xff,
};

const COMMANDS = {
	CONNECT: 0x01,
};

const ADDRESS_TYPES = {
	IPV4: 0x01,
	DOMAIN: 0x03,
	IPV6: 0x04,
};

const REPLY_NAMES: Record<number, string> = {
	0x00: "succeeded",
	0x01: "general SOCKS server failure",
	0x02: "connection not allowed by ruleset",
	0x03: "Network unreachable",
	0x04: "Host unreachable",
	0x05: "Connection refused",
	0x06: "TTL expired",
	0x07: "Command not supported",
	0x08: "Address type not supported",
};

class DataBuffer {
	private chunks: Buffer[] = [];
	private totalSize = 0;
	private resolve: ((data: Buffer) => void) | null = null;
	private reject: ((err: Error) => void) | null = null;
	private _closed = false;
	private _error: Error | null = null;

	push(data: Buffer) {
		this.chunks.push(data);
		this.totalSize += data.length;
		this.flush();
	}

	close(error?: Error) {
		this._closed = true;
		if (error) this._error = error;
		if (this.resolve) {
			if (error) {
				this.reject!(error);
			} else {
				this.resolve(this.flushBuffer());
			}
			this.resolve = null;
			this.reject = null;
		}
	}

	private flushBuffer(): Buffer {
		const combined = Buffer.concat(this.chunks, this.totalSize);
		this.chunks = [];
		this.totalSize = 0;
		return combined;
	}

	private flush() {
		if (this.resolve && this.totalSize > 0) {
			const data = this.flushBuffer();
			this.resolve(data);
			this.resolve = null;
			this.reject = null;
		}
	}

	async get(): Promise<Buffer | null> {
		if (this._closed) {
			if (this._error) throw this._error;
			return null;
		}
		if (this.totalSize > 0) {
			return this.flushBuffer();
		}
		return new Promise<Buffer>((resolve, reject) => {
			this.resolve = resolve;
			this.reject = reject;
		});
	}
}

async function socks5Connect(
	proxyHost: string,
	proxyPort: number,
	targetHost: string,
	targetPort: number,
	username?: string,
	password?: string
): Promise<net.Socket> {
	const socket = new net.Socket();

	await new Promise<void>((resolve, reject) => {
		socket.on("error", reject);
		socket.connect(proxyPort, proxyHost, () => {
			socket.removeListener("error", reject);
			resolve();
		});
	});

	try {
		const isDomain = !net.isIP(targetHost);

		const authMethods = [AUTH_METHODS.NO_AUTH];
		if (username && password) {
			authMethods.push(AUTH_METHODS.USERNAME_PASSWORD);
		}

		const msg = Buffer.alloc(2 + authMethods.length);
		msg[0] = SOCKS_VERSION;
		msg[1] = authMethods.length;
		for (let i = 0; i < authMethods.length; i++) {
			msg[2 + i] = authMethods[i];
		}
		await writeFull(socket, msg);

		const authResponse = await readExact(socket, 2);
		if (authResponse[0] !== SOCKS_VERSION) {
			throw new Error(`SOCKS5: invalid version in auth response: ${authResponse[0]}`);
		}

		const chosenMethod = authResponse[1];
		if (chosenMethod === AUTH_METHODS.NO_ACCEPTABLE) {
			throw new Error("SOCKS5: no acceptable authentication method");
		}

		if (chosenMethod === AUTH_METHODS.USERNAME_PASSWORD) {
			if (!username || !password) {
				throw new Error("SOCKS5: server requires auth but no credentials provided");
			}

			const unameBytes = Buffer.from(username, "utf-8");
			const passwdBytes = Buffer.from(password, "utf-8");
			const authReq = Buffer.alloc(3 + unameBytes.length + passwdBytes.length);
			let offset = 0;
			authReq[offset++] = 0x01;
			authReq[offset++] = unameBytes.length;
			authReq.set(unameBytes, offset);
			offset += unameBytes.length;
			authReq[offset++] = passwdBytes.length;
			authReq.set(passwdBytes, offset);

			await writeFull(socket, authReq);

			const authResult = await readExact(socket, 2);
			if (authResult[0] !== 0x01 || authResult[1] !== 0x00) {
				throw new Error("SOCKS5: username/password authentication failed");
			}
		}

		let addrLen: number;
		let addrBytes: Buffer;

		if (isDomain) {
			const hostBytes = Buffer.from(targetHost, "utf-8");
			addrLen = 1 + hostBytes.length + 2;
			addrBytes = Buffer.alloc(addrLen);
			addrBytes[0] = ADDRESS_TYPES.DOMAIN;
			addrBytes[1] = hostBytes.length;
			hostBytes.copy(addrBytes, 2);
			addrBytes.writeUInt16BE(targetPort, 2 + hostBytes.length);
		} else {
			const ipLevel = net.isIP(targetHost);
			if (ipLevel === 4) {
				addrLen = 1 + 4 + 2;
				addrBytes = Buffer.alloc(addrLen);
				addrBytes[0] = ADDRESS_TYPES.IPV4;
				const parts = targetHost.split(".").map(Number);
				for (let i = 0; i < 4; i++) addrBytes[1 + i] = parts[i];
				addrBytes.writeUInt16BE(targetPort, 5);
			} else if (ipLevel === 6) {
				addrLen = 1 + 16 + 2;
				addrBytes = Buffer.alloc(addrLen);
				addrBytes[0] = ADDRESS_TYPES.IPV6;
				const parts: number[] = [];
				const raw = targetHost.split(":");
				for (const s of raw) {
					if (s === "") {
						const missing = 8 - raw.length + 1;
						for (let j = 0; j < missing; j++) {
							parts.push(0, 0);
						}
					} else {
						const padded = s.padStart(4, "0");
						parts.push(parseInt(padded.slice(0, 2), 16));
						parts.push(parseInt(padded.slice(2, 4), 16));
					}
				}
				for (let i = 0; i < 16; i++) addrBytes[1 + i] = parts[i] || 0;
				addrBytes.writeUInt16BE(targetPort, 17);
			} else {
				throw new Error(`SOCKS5: invalid IP address: ${targetHost}`);
			}
		}

		const connectMsg = Buffer.alloc(4 + addrLen);
		connectMsg[0] = SOCKS_VERSION;
		connectMsg[1] = COMMANDS.CONNECT;
		connectMsg[2] = RESERVED;
		connectMsg[3] = addrBytes[0];
		addrBytes.copy(connectMsg, 4);

		await writeFull(socket, connectMsg);

		const response = await readExact(socket, 4);
		if (response[0] !== SOCKS_VERSION) {
			throw new Error(`SOCKS5: invalid version in connect response: ${response[0]}`);
		}
		if (response[1] !== 0x00) {
			const reason = REPLY_NAMES[response[1]] || `unknown error code ${response[1]}`;
			throw new Error(`SOCKS5: connect failed - ${reason}`);
		}

		const boundAddrType = response[3];
		if (boundAddrType === ADDRESS_TYPES.IPV4) {
			await readExact(socket, 4 + 2);
		} else if (boundAddrType === ADDRESS_TYPES.IPV6) {
			await readExact(socket, 16 + 2);
		} else if (boundAddrType === ADDRESS_TYPES.DOMAIN) {
			const domainLenBuf = await readExact(socket, 1);
			await readExact(socket, domainLenBuf[0] + 2);
		} else {
			throw new Error(`SOCKS5: unknown address type in response: ${boundAddrType}`);
		}
	} catch (err) {
		socket.destroy();
		throw err;
	}

	return socket;
}

function writeFull(socket: net.Socket, data: Buffer): Promise<void> {
	return new Promise((resolve, reject) => {
		socket.write(data, (err) => {
			if (err) reject(err);
			else resolve();
		});
	});
}

function readExact(socket: net.Socket, length: number): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		if (length === 0) {
			resolve(Buffer.alloc(0));
			return;
		}
		const chunks: Buffer[] = [];
		let received = 0;

		function onData(data: Buffer) {
			chunks.push(data);
			received += data.length;
			if (received >= length) {
				cleanup();
				const combined = Buffer.concat(chunks);
				if (combined.length > length) {
					socket.unshift(combined.subarray(length));
				}
				resolve(combined.subarray(0, length));
			}
		}

		function onError(err: Error) {
			cleanup();
			reject(err);
		}

		function onClose() {
			cleanup();
			reject(new Error("SOCKS5: connection closed during read"));
		}

		function cleanup() {
			socket.removeListener("data", onData);
			socket.removeListener("error", onError);
			socket.removeListener("close", onClose);
		}

		socket.on("data", onData);
		socket.on("error", onError);
		socket.on("close", onClose);
	});
}

async function httpConnectProxyConnect(
	proxyHost: string,
	proxyPort: number,
	targetHost: string,
	targetPort: number,
	username?: string,
	password?: string
): Promise<net.Socket> {
	const socket = new net.Socket();

	await new Promise<void>((resolve, reject) => {
		socket.on("error", reject);
		socket.connect(proxyPort, proxyHost, () => {
			socket.removeListener("error", reject);
			resolve();
		});
	});

	try {
		const authHeader = username && password
			? `Proxy-Authorization: Basic ${Buffer.from(`${username}:${password}`).toString("base64")}\r\n`
			: "";

		const connectReq = [
			`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n`,
			`Host: ${targetHost}:${targetPort}\r\n`,
			authHeader,
			"\r\n",
		].join("");

		await writeFull(socket, Buffer.from(connectReq));

		const response = await readHttpResponse(socket);
		const statusLine = response.toString("utf-8");
		const statusMatch = statusLine.match(/HTTP\/\d\.\d (\d+)/);
		if (!statusMatch || statusMatch[1] !== "200") {
			throw new Error(`HTTP CONNECT proxy returned status ${statusMatch?.[1] || "unknown"}`);
		}
	} catch (err) {
		socket.destroy();
		throw err;
	}

	return socket;
}

async function readHttpResponse(socket: net.Socket): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let buffer = Buffer.alloc(0);

	while (true) {
		const data = await new Promise<Buffer>((resolve, reject) => {
			socket.once("data", resolve);
			socket.once("error", reject);
			socket.once("close", () => reject(new Error("Connection closed")));
		});
		buffer = Buffer.concat([buffer, data]);

		const headerEnd = buffer.indexOf("\r\n\r\n");
		if (headerEnd !== -1) {
			const afterHeaders = buffer.subarray(headerEnd + 4);
			if (afterHeaders.length > 0) {
				socket.unshift(afterHeaders);
			}
			return buffer.subarray(0, headerEnd + 4);
		}
	}
}

export type ProxyProtocol = "socks5" | "http";

export interface ProxySocket {
	hostname: string;
	port: number;
	connect(): Promise<void>;
	recv(): Promise<Buffer | null>;
	send(data: Buffer): Promise<void>;
	close(): void;
	pause(): void;
	resume(): void;
}

function createProxySocket(
	targetHost: string,
	targetPort: number,
	proxyHost: string,
	proxyPort: number,
	protocol: ProxyProtocol = "socks5",
	username?: string,
	password?: string
): ProxySocket {
	if (protocol === "http") {
		return new HttpConnectProxySocket(targetHost, targetPort, proxyHost, proxyPort, username, password);
	}
	return new SocksProxySocket(targetHost, targetPort, proxyHost, proxyPort, username, password);
}

export class SocksProxySocket implements ProxySocket {
	hostname: string;
	port: number;
	private proxyHost: string;
	private proxyPort: number;
	private username?: string;
	private password?: string;

	private socket: net.Socket | null = null;
	private dataBuffer = new DataBuffer();
	private paused = false;
	private _closed = false;

	constructor(
		targetHost: string,
		targetPort: number,
		proxyHost: string,
		proxyPort: number,
		username?: string,
		password?: string
	) {
		this.hostname = targetHost;
		this.port = targetPort;
		this.proxyHost = proxyHost;
		this.proxyPort = proxyPort;
		this.username = username;
		this.password = password;
	}

	async connect(): Promise<void> {
		const rawSocket = await socks5Connect(
			this.proxyHost,
			this.proxyPort,
			this.hostname,
			this.port,
			this.username,
			this.password
		);

		this.socket = rawSocket;

		rawSocket.on("data", (data) => {
			this.dataBuffer.push(data);
		});

		rawSocket.on("close", () => {
			if (!this._closed) {
				this.dataBuffer.close();
			}
		});

		rawSocket.on("error", (err) => {
			this.dataBuffer.close(err);
		});
	}

	async recv(): Promise<Buffer | null> {
		if (this._closed) return null;
		try {
			return await this.dataBuffer.get();
		} catch {
			return null;
		}
	}

	async send(data: Buffer): Promise<void> {
		if (!this.socket) throw new Error("SOCKS proxy socket not connected");
		await new Promise<void>((resolve, reject) => {
			this.socket!.write(data, (err) => {
				if (err) reject(err);
				else resolve();
			});
		});
	}

	close(): void {
		this._closed = true;
		this.dataBuffer.close();
		if (this.socket) {
			this.socket.end();
			this.socket = null;
		}
	}

	pause(): void {
		if (!this.socket) return;
		this.socket.pause();
		this.paused = true;
	}

	resume(): void {
		if (!this.socket) return;
		if (this.paused) {
			this.socket.resume();
			this.paused = false;
		}
	}
}

export class HttpConnectProxySocket implements ProxySocket {
	hostname: string;
	port: number;
	private proxyHost: string;
	private proxyPort: number;
	private username?: string;
	private password?: string;

	private socket: net.Socket | null = null;
	private dataBuffer = new DataBuffer();
	private paused = false;
	private _closed = false;

	constructor(
		targetHost: string,
		targetPort: number,
		proxyHost: string,
		proxyPort: number,
		username?: string,
		password?: string
	) {
		this.hostname = targetHost;
		this.port = targetPort;
		this.proxyHost = proxyHost;
		this.proxyPort = proxyPort;
		this.username = username;
		this.password = password;
	}

	async connect(): Promise<void> {
		const rawSocket = await httpConnectProxyConnect(
			this.proxyHost,
			this.proxyPort,
			this.hostname,
			this.port,
			this.username,
			this.password
		);

		this.socket = rawSocket;

		rawSocket.on("data", (data) => {
			this.dataBuffer.push(data);
		});

		rawSocket.on("close", () => {
			if (!this._closed) {
				this.dataBuffer.close();
			}
		});

		rawSocket.on("error", (err) => {
			this.dataBuffer.close(err);
		});
	}

	async recv(): Promise<Buffer | null> {
		if (this._closed) return null;
		try {
			return await this.dataBuffer.get();
		} catch {
			return null;
		}
	}

	async send(data: Buffer): Promise<void> {
		if (!this.socket) throw new Error("HTTP CONNECT proxy socket not connected");
		await new Promise<void>((resolve, reject) => {
			this.socket!.write(data, (err) => {
				if (err) reject(err);
				else resolve();
			});
		});
	}

	close(): void {
		this._closed = true;
		this.dataBuffer.close();
		if (this.socket) {
			this.socket.end();
			this.socket = null;
		}
	}

	pause(): void {
		if (!this.socket) return;
		this.socket.pause();
		this.paused = true;
	}

	resume(): void {
		if (!this.socket) return;
		if (this.paused) {
			this.socket.resume();
			this.paused = false;
		}
	}
}

export { createProxySocket };
