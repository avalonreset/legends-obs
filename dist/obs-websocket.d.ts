import type { JsonObject } from "./types.js";
import { type ObsWebSocketConfig } from "./obs-config.js";
/** Default per-request timeout for obs-websocket requests, in milliseconds. */
export declare const DEFAULT_REQUEST_TIMEOUT_MS = 8000;
export interface ObsWebSocketConnectOptions {
    /** Per-request timeout in milliseconds (default {@link DEFAULT_REQUEST_TIMEOUT_MS}). */
    requestTimeoutMs?: number;
}
export declare function normalizeLoopbackHost(host: string): string;
export declare class ObsWebSocketClient {
    private readonly socket;
    private readonly requestTimeoutMs;
    private readonly pending;
    private nextRequestId;
    private constructor();
    static connect(host: string, config: ObsWebSocketConfig, timeoutMs?: number, options?: ObsWebSocketConnectOptions): Promise<ObsWebSocketClient>;
    request<T extends JsonObject = JsonObject>(requestType: string, requestData?: JsonObject): Promise<T>;
    close(): Promise<void>;
    private handleMessage;
    private rejectPending;
}
export declare function getOutputActivity(client: ObsWebSocketClient): Promise<JsonObject>;
export declare function assertOutputsIdle(client: ObsWebSocketClient): Promise<JsonObject>;
