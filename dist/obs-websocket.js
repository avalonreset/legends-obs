import crypto from "node:crypto";
import { isValidPort } from "./obs-config.js";
function sha256Base64(value) {
    return crypto.createHash("sha256").update(value).digest("base64");
}
/** Default per-request timeout for obs-websocket requests, in milliseconds. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 8000;
/** obs-websocket v5 close code for a failed Identify authentication. */
const OBS_CLOSE_AUTHENTICATION_FAILED = 4009;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const PRINTABLE_TOKEN_RE = /^[\x21-\x7e]{1,256}$/;
export function normalizeLoopbackHost(host) {
    if (typeof host !== "string") {
        throw new Error("OBS WebSocket host must be a loopback address (127.0.0.1, ::1, or localhost)");
    }
    const trimmed = host.trim().toLowerCase();
    if (!LOOPBACK_HOSTS.has(trimmed)) {
        throw new Error(`Refusing non-loopback OBS WebSocket host: ${host}`);
    }
    return trimmed === "::1" ? "[::1]" : trimmed;
}
export class ObsWebSocketClient {
    socket;
    requestTimeoutMs;
    pending = new Map();
    nextRequestId = 1;
    constructor(socket, requestTimeoutMs) {
        this.socket = socket;
        this.requestTimeoutMs = requestTimeoutMs;
    }
    static async connect(host, config, timeoutMs = 5000, options = {}) {
        const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            throw new Error(`Invalid OBS WebSocket identify timeout: ${String(timeoutMs)}`);
        }
        if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
            throw new Error(`Invalid OBS WebSocket request timeout: ${String(options.requestTimeoutMs)}`);
        }
        if (!config.server_enabled)
            throw new Error("OBS WebSocket server is disabled");
        if (!isValidPort(config.server_port))
            throw new Error(`Invalid OBS WebSocket server_port: ${String(config.server_port)}`);
        if (config.auth_required && !config.server_password)
            throw new Error("OBS WebSocket authentication is enabled but no password is configured");
        const normalizedHost = normalizeLoopbackHost(host);
        const socket = new WebSocket(`ws://${normalizedHost}:${config.server_port}`);
        const client = new ObsWebSocketClient(socket, requestTimeoutMs);
        await new Promise((resolve, reject) => {
            let settled = false;
            // Every identify failure (timeout, auth close, transport error, protocol
            // error) rejects once and closes the socket so no half-open handle leaks
            // and keeps the CLI process alive.
            const fail = (error) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                reject(error);
                try {
                    if (socket.readyState !== WebSocket.CLOSED && socket.readyState !== WebSocket.CLOSING)
                        socket.close();
                }
                catch {
                    // Closing a socket that never opened can throw; the identify already failed.
                }
            };
            const timer = setTimeout(() => fail(new Error("Timed out identifying with OBS WebSocket")), timeoutMs);
            socket.onerror = () => fail(new Error(`Could not connect to OBS WebSocket on ${normalizedHost}:${config.server_port}`));
            socket.onclose = (event) => fail(new Error(event.code === OBS_CLOSE_AUTHENTICATION_FAILED
                ? `OBS WebSocket authentication failed (${OBS_CLOSE_AUTHENTICATION_FAILED}): check the server password in Tools > WebSocket Server Settings`
                : `OBS WebSocket closed during identify (code ${event.code}${event.reason ? `: ${event.reason}` : ""})`));
            socket.onmessage = (event) => {
                try {
                    const message = JSON.parse(String(event.data));
                    if (message.op === 0) {
                        const offeredRpcVersion = Number(message.d.rpcVersion);
                        if (!Number.isFinite(offeredRpcVersion) || offeredRpcVersion < 1) {
                            fail(new Error(`OBS WebSocket does not offer supported RPC version 1 (offered ${String(message.d.rpcVersion)})`));
                            return;
                        }
                        const identification = { rpcVersion: 1, eventSubscriptions: 0 };
                        const authentication = message.d.authentication;
                        if (authentication && config.auth_required === true && typeof config.server_password === "string" && config.server_password.length > 0) {
                            const salt = typeof authentication.salt === "string" ? authentication.salt : "";
                            const challenge = typeof authentication.challenge === "string" ? authentication.challenge : "";
                            if (!PRINTABLE_TOKEN_RE.test(salt) || !PRINTABLE_TOKEN_RE.test(challenge)) {
                                fail(new Error("OBS WebSocket offered malformed authentication salt or challenge"));
                                return;
                            }
                            const secret = sha256Base64(`${config.server_password}${salt}`);
                            identification.authentication = sha256Base64(`${secret}${challenge}`);
                        }
                        socket.send(JSON.stringify({ op: 1, d: identification }));
                        return;
                    }
                    if (message.op === 2) {
                        const negotiatedRpcVersion = Number(message.d.negotiatedRpcVersion);
                        if (negotiatedRpcVersion !== 1) {
                            fail(new Error(`OBS WebSocket negotiated unsupported RPC version ${String(message.d.negotiatedRpcVersion)}`));
                            return;
                        }
                        if (settled)
                            return;
                        settled = true;
                        clearTimeout(timer);
                        socket.onerror = () => client.rejectPending(new Error("OBS WebSocket transport error"));
                        socket.onclose = () => client.rejectPending(new Error("OBS WebSocket closed before pending requests completed"));
                        socket.onmessage = (requestEvent) => client.handleMessage(String(requestEvent.data));
                        resolve();
                    }
                }
                catch (error) {
                    fail(error instanceof Error ? error : new Error(String(error)));
                }
            };
        });
        return client;
    }
    async request(requestType, requestData = {}) {
        if (this.socket.readyState !== WebSocket.OPEN)
            throw new Error("OBS WebSocket is not open");
        const requestId = String(this.nextRequestId++);
        return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                reject(new Error(`${requestType} timed out`));
            }, this.requestTimeoutMs);
            this.pending.set(requestId, {
                resolve: (value) => resolve(value),
                reject,
                timer,
            });
            try {
                this.socket.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
            }
            catch (error) {
                this.pending.delete(requestId);
                clearTimeout(timer);
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }
    async close() {
        if (this.socket.readyState === WebSocket.CLOSED)
            return;
        await new Promise((resolve) => {
            const timer = setTimeout(resolve, 500);
            this.socket.addEventListener("close", () => {
                clearTimeout(timer);
                resolve();
            }, { once: true });
            this.socket.close(1000);
        });
    }
    handleMessage(raw) {
        let message;
        try {
            message = JSON.parse(raw);
        }
        catch {
            return;
        }
        if (!message || typeof message !== "object" || message.op !== 7 || !message.d || typeof message.d !== "object")
            return;
        const d = message.d;
        const requestId = String(d.requestId);
        const pending = this.pending.get(requestId);
        if (!pending)
            return;
        this.pending.delete(requestId);
        clearTimeout(pending.timer);
        const status = (d.requestStatus && typeof d.requestStatus === "object" ? d.requestStatus : {});
        if (status.result === true) {
            pending.resolve(d.responseData ?? {});
        }
        else {
            pending.reject(new Error(`${String(d.requestType)} failed (${String(status.code ?? "unknown")}): ${String(status.comment ?? "unknown error")}`));
        }
    }
    rejectPending(error) {
        for (const [requestId, pending] of this.pending) {
            this.pending.delete(requestId);
            clearTimeout(pending.timer);
            pending.reject(error);
        }
    }
}
export async function getOutputActivity(client) {
    const status = async (requestType) => {
        try {
            return await client.request(requestType);
        }
        catch (error) {
            // OBS reports disabled/unavailable outputs with 604. An unavailable
            // replay buffer or virtual camera is inactive, not an unsafe mutation.
            if (error instanceof Error && /\(604\):/.test(error.message))
                return { outputActive: false };
            throw error;
        }
    };
    const [record, stream, replay, virtualCamera] = await Promise.all([
        status("GetRecordStatus"),
        status("GetStreamStatus"),
        status("GetReplayBufferStatus"),
        status("GetVirtualCamStatus"),
    ]);
    return {
        recording: record.outputActive === true,
        streaming: stream.outputActive === true,
        replayBuffer: replay.outputActive === true,
        virtualCamera: virtualCamera.outputActive === true,
    };
}
export async function assertOutputsIdle(client) {
    const activity = await getOutputActivity(client);
    const active = Object.entries(activity).filter(([, value]) => value === true).map(([name]) => name);
    if (active.length > 0)
        throw new Error(`Refusing profile mutation while outputs are active: ${active.join(", ")}`);
    return activity;
}
//# sourceMappingURL=obs-websocket.js.map