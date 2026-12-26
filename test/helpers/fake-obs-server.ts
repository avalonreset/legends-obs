// Hermetic fake obs-websocket v5 server for tests.
//
// Implements just enough of RFC 6455 (handshake, masked client text frames,
// close/ping) and the obs-websocket v5 protocol (Hello/Identify/Identified,
// Request/RequestResponse) to drive ObsWebSocketClient over a real loopback
// socket. It never talks to a real OBS instance and never records anything.

import crypto from "node:crypto";
import http from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";

type Json = Record<string, unknown>;

export class ObsRequestError extends Error {
  constructor(readonly code: number, readonly comment: string) {
    super(comment);
  }
}

export interface FakeObsState {
  obsVersion: string;
  obsWebSocketVersion: string;
  scenes: Array<{ sceneName: string; sceneUuid: string; sceneIndex: number }>;
  inputs: Array<{ inputName: string; inputUuid: string; inputKind: string }>;
  sceneItems: Record<string, Array<{ sourceName: string; sceneItemId: number; sceneItemEnabled: boolean }>>;
  currentProgramScene: string;
  recording: boolean;
  streaming: boolean;
  virtualCamera: boolean;
  replayBufferAvailable: boolean;
  replayBuffer: boolean;
  recordDirectory: string;
  nextOutputPath: string;
  stats: Json;
  micInputName: string | null;
  micKind: string;
  micDeviceId: string;
  micMuted: boolean;
  micVolumeMul: number;
  micTracks: Record<string, boolean>;
  devices: Array<{ itemName: string; itemValue: string; itemEnabled: boolean }>;
  canvases: Json[] | null;
  filterKinds: string[];
  currentProfileName: string;
}

export type FakeHandler = (data: Json, server: FakeObsServer) => Json | undefined | Promise<Json | undefined>;

export interface FakeObsOptions {
  /** Require obs-websocket authentication with this password. */
  password?: string;
  /** rpcVersion offered in Hello (default 1). */
  rpcVersion?: unknown;
  /** negotiatedRpcVersion returned in Identified (default 1). */
  negotiatedRpcVersion?: unknown;
  /** Override the Hello authentication block (e.g. malformed salt). */
  helloAuthentication?: Json;
  /** Never send Hello (simulates a hung OBS). */
  silent?: boolean;
  /** Close with this code and reason as soon as Identify arrives. */
  closeOnIdentify?: { code: number; reason: string };
  /** Bind to this port (for restart-on-same-port tests). */
  port?: number;
  /** Per-request delay in ms (to force out-of-order responses). */
  delays?: Record<string, number>;
  /** Abruptly destroy the TCP socket when this request arrives. */
  dropOnRequest?: string;
  /** Override or add request handlers. */
  handlers?: Record<string, FakeHandler>;
  state?: Partial<FakeObsState>;
}

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function sha256Base64(value: string): string {
  return crypto.createHash("sha256").update(value).digest("base64");
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

export function defaultFakeState(): FakeObsState {
  return {
    obsVersion: "31.1.0",
    obsWebSocketVersion: "5.6.0",
    scenes: [
      { sceneName: "Panel-AB", sceneUuid: "scene-ab", sceneIndex: 1 },
      { sceneName: "Panel-CD", sceneUuid: "scene-cd", sceneIndex: 0 },
    ],
    inputs: [
      { inputName: "Mic/Aux", inputUuid: "input-mic", inputKind: "wasapi_input_capture" },
      { inputName: "Display AB", inputUuid: "input-ab", inputKind: "monitor_capture" },
      { inputName: "Display CD", inputUuid: "input-cd", inputKind: "monitor_capture" },
    ],
    sceneItems: {
      "Panel-AB": [{ sourceName: "Display AB", sceneItemId: 1, sceneItemEnabled: true }],
      "Panel-CD": [{ sourceName: "Display CD", sceneItemId: 2, sceneItemEnabled: true }],
    },
    currentProgramScene: "Panel-CD",
    recording: false,
    streaming: false,
    virtualCamera: false,
    replayBufferAvailable: false,
    replayBuffer: false,
    recordDirectory: os.tmpdir(),
    nextOutputPath: path.join(os.tmpdir(), "legends-obs-fake-recording.mkv"),
    stats: {
      activeFps: 60,
      averageFrameRenderTime: 1.2,
      availableDiskSpace: 512000,
      renderSkippedFrames: 0,
      outputSkippedFrames: 0,
    },
    micInputName: "Mic/Aux",
    micKind: "wasapi_input_capture",
    micDeviceId: "default",
    micMuted: false,
    micVolumeMul: 1,
    micTracks: { "1": true, "2": false },
    devices: [
      { itemName: "Default", itemValue: "default", itemEnabled: true },
      { itemName: "Studio USB Mic", itemValue: "{studio-usb}", itemEnabled: true },
    ],
    canvases: [{ canvasName: "Main", canvasUuid: "canvas-main" }],
    filterKinds: ["sdr_on_hdr_filter", "hdr_tonemap_filter", "noise_suppress_filter_v2"],
    currentProfileName: "Legends",
  };
}

function requireScene(state: FakeObsState, sceneName: unknown): void {
  if (!state.scenes.some((scene) => scene.sceneName === sceneName)) {
    throw new ObsRequestError(600, `No source was found by the name of \`${String(sceneName)}\`.`);
  }
}

function defaultHandlers(): Record<string, FakeHandler> {
  return {
    GetVersion: (_d, s) => ({
      obsVersion: s.state.obsVersion,
      obsWebSocketVersion: s.state.obsWebSocketVersion,
      rpcVersion: 1,
      platform: "windows",
      platformDescription: "Windows 11 (fake)",
      availableRequests: Object.keys(s.handlers),
    }),
    GetStats: (_d, s) => ({ ...s.state.stats }),
    GetProfileList: (_d, s) => ({ currentProfileName: s.state.currentProfileName, profiles: [s.state.currentProfileName] }),
    GetRecordStatus: (_d, s) => ({
      outputActive: s.state.recording,
      outputPaused: false,
      outputTimecode: s.state.recording ? "00:00:01.000" : "00:00:00.000",
      outputBytes: s.state.recording ? 1024 : 0,
    }),
    GetStreamStatus: (_d, s) => ({ outputActive: s.state.streaming }),
    GetVirtualCamStatus: (_d, s) => ({ outputActive: s.state.virtualCamera }),
    GetReplayBufferStatus: (_d, s) => {
      if (!s.state.replayBufferAvailable) throw new ObsRequestError(604, "Replay buffer is not available.");
      return { outputActive: s.state.replayBuffer };
    },
    StartRecord: (_d, s) => {
      if (s.state.recording) throw new ObsRequestError(500, "Recording is already active.");
      s.state.recording = true;
      return undefined;
    },
    StopRecord: (_d, s) => {
      if (!s.state.recording) throw new ObsRequestError(501, "Recording is not active.");
      s.state.recording = false;
      return { outputPath: s.state.nextOutputPath };
    },
    GetRecordDirectory: (_d, s) => ({ recordDirectory: s.state.recordDirectory }),
    GetSceneList: (_d, s) => ({
      currentProgramSceneName: s.state.currentProgramScene,
      currentPreviewSceneName: null,
      scenes: s.state.scenes.map((scene) => ({ ...scene })),
    }),
    GetCurrentProgramScene: (_d, s) => ({
      currentProgramSceneName: s.state.currentProgramScene,
      sceneName: s.state.currentProgramScene,
    }),
    SetCurrentProgramScene: (d, s) => {
      requireScene(s.state, d.sceneName);
      s.state.currentProgramScene = String(d.sceneName);
      return undefined;
    },
    GetInputList: (_d, s) => ({ inputs: s.state.inputs.map((input) => ({ ...input })) }),
    SetInputName: (d, s) => {
      const input = s.state.inputs.find((item) => item.inputName === d.inputName);
      if (!input) throw new ObsRequestError(600, `No source was found by the name of \`${String(d.inputName)}\`.`);
      if (s.state.inputs.some((item) => item.inputName === d.newInputName)) {
        throw new ObsRequestError(601, "A source already exists by that new input name.");
      }
      input.inputName = String(d.newInputName);
      return undefined;
    },
    SetSceneName: (d, s) => {
      requireScene(s.state, d.sceneName);
      if (s.state.scenes.some((scene) => scene.sceneName === d.newSceneName)) {
        throw new ObsRequestError(601, "A source already exists by that new scene name.");
      }
      const scene = s.state.scenes.find((item) => item.sceneName === d.sceneName)!;
      const items = s.state.sceneItems[scene.sceneName] ?? [];
      delete s.state.sceneItems[scene.sceneName];
      scene.sceneName = String(d.newSceneName);
      s.state.sceneItems[scene.sceneName] = items;
      if (s.state.currentProgramScene === d.sceneName) s.state.currentProgramScene = scene.sceneName;
      return undefined;
    },
    GetSceneItemList: (d, s) => {
      const scene = s.state.scenes.find((item) => item.sceneName === d.sceneName || item.sceneUuid === d.sceneUuid);
      if (!scene) throw new ObsRequestError(600, "No scene was found.");
      return { sceneItems: (s.state.sceneItems[scene.sceneName] ?? []).map((item) => ({ ...item })) };
    },
    GetMonitorList: () => ({ monitors: [{ monitorName: "Fake 4K", monitorWidth: 3840, monitorHeight: 2160, monitorIndex: 0 }] }),
    GetSpecialInputs: (_d, s) => ({ desktop1: null, mic1: s.state.micInputName }),
    GetInputSettings: (d, s) => {
      if (d.inputName !== s.state.micInputName) throw new ObsRequestError(600, "No input was found.");
      return { inputKind: s.state.micKind, inputSettings: { device_id: s.state.micDeviceId } };
    },
    SetInputSettings: (d, s) => {
      const settings = (d.inputSettings ?? {}) as Json;
      if (typeof settings.device_id === "string") s.state.micDeviceId = settings.device_id;
      return undefined;
    },
    GetInputPropertiesListPropertyItems: (_d, s) => ({ propertyItems: s.state.devices.map((item) => ({ ...item })) }),
    GetInputMute: (_d, s) => ({ inputMuted: s.state.micMuted }),
    GetInputVolume: (_d, s) => ({ inputVolumeMul: s.state.micVolumeMul, inputVolumeDb: s.state.micVolumeMul > 0 ? 0 : -100 }),
    GetInputAudioTracks: (_d, s) => ({ inputAudioTracks: { ...s.state.micTracks } }),
    GetCanvasList: (_d, s) => {
      if (s.state.canvases === null) throw new ObsRequestError(204, "Your request type is not valid.");
      return { canvases: s.state.canvases };
    },
    GetSourceFilterKindList: (_d, s) => ({ sourceFilterKinds: [...s.state.filterKinds] }),
  };
}

interface Connection {
  socket: Duplex;
  identified: boolean;
  buffer: Buffer;
}

export class FakeObsServer {
  readonly state: FakeObsState;
  readonly handlers: Record<string, FakeHandler>;
  readonly requests: Array<{ requestType: string; requestData: Json }> = [];
  readonly identifyMessages: Json[] = [];
  readonly closeCodesSent: number[] = [];
  connectionAttempts = 0;
  private readonly connections = new Set<Connection>();
  private readonly server: http.Server;
  private readonly salt = "fake-salt-0123456789";
  private readonly challenge = "fake-challenge-abcdef";
  port = 0;

  private constructor(readonly options: FakeObsOptions) {
    this.state = { ...defaultFakeState(), ...(options.state ?? {}) };
    this.handlers = { ...defaultHandlers(), ...(options.handlers ?? {}) };
    this.server = http.createServer((_req, res) => {
      res.writeHead(426).end();
    });
    this.server.on("upgrade", (req, socket) => this.handleUpgrade(req, socket));
  }

  static async start(options: FakeObsOptions = {}): Promise<FakeObsServer> {
    const fake = new FakeObsServer(options);
    await new Promise<void>((resolve, reject) => {
      fake.server.once("error", reject);
      fake.server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
    });
    fake.port = (fake.server.address() as AddressInfo).port;
    return fake;
  }

  /** WebSocket config shaped like obs-websocket's plugin_config/obs-websocket/config.json. */
  wsConfig(overrides: Json = {}): { server_enabled: boolean; server_port: number; auth_required: boolean; server_password?: string } {
    return {
      server_enabled: true,
      server_port: this.port,
      auth_required: Boolean(this.options.password),
      ...(this.options.password ? { server_password: this.options.password } : {}),
      ...overrides,
    } as { server_enabled: boolean; server_port: number; auth_required: boolean; server_password?: string };
  }

  get openConnections(): number {
    return [...this.connections].filter((connection) => !connection.socket.destroyed).length;
  }

  requestTypes(): string[] {
    return this.requests.map((request) => request.requestType);
  }

  /** Abruptly drop every live TCP connection (simulates OBS crash / restart). */
  dropAll(): void {
    for (const connection of this.connections) connection.socket.destroy();
    this.connections.clear();
  }

  /** Send a raw text frame to every identified connection. */
  sendRawToAll(text: string): void {
    for (const connection of this.connections) {
      if (connection.identified) connection.socket.write(encodeFrame(0x1, Buffer.from(text, "utf8")));
    }
  }

  async close(): Promise<void> {
    this.dropAll();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private handleUpgrade(req: http.IncomingMessage, socket: Duplex): void {
    this.connectionAttempts += 1;
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = crypto.createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    (socket as Socket).setNoDelay?.(true);
    const connection: Connection = { socket, identified: false, buffer: Buffer.alloc(0) };
    this.connections.add(connection);
    socket.on("data", (chunk: Buffer) => this.onData(connection, chunk));
    socket.on("error", () => undefined);
    socket.on("close", () => this.connections.delete(connection));

    if (!this.options.silent) {
      const hello: Json = {
        obsWebSocketVersion: this.state.obsWebSocketVersion,
        rpcVersion: this.options.rpcVersion ?? 1,
      };
      if (this.options.helloAuthentication) hello.authentication = this.options.helloAuthentication;
      else if (this.options.password) hello.authentication = { challenge: this.challenge, salt: this.salt };
      this.send(connection, { op: 0, d: hello });
    }
  }

  private send(connection: Connection, message: Json): void {
    if (connection.socket.destroyed) return;
    connection.socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(message), "utf8")));
  }

  private closeWith(connection: Connection, code: number, reason: string): void {
    this.closeCodesSent.push(code);
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code, 0);
    payload.write(reason, 2);
    connection.socket.write(encodeFrame(0x8, payload));
    connection.socket.end();
  }

  private onData(connection: Connection, chunk: Buffer): void {
    connection.buffer = Buffer.concat([connection.buffer, chunk]);
    while (connection.buffer.length >= 2) {
      const buf = connection.buffer;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let length = buf[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buf.length < 4) return;
        length = buf.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buf.length < 10) return;
        length = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskOffset = offset;
      if (masked) offset += 4;
      if (buf.length < offset + length) return;
      const payload = Buffer.from(buf.subarray(offset, offset + length));
      if (masked) {
        for (let index = 0; index < payload.length; index += 1) payload[index] ^= buf[maskOffset + (index % 4)];
      }
      connection.buffer = buf.subarray(offset + length);

      if (opcode === 0x8) {
        if (!connection.socket.destroyed) {
          connection.socket.write(encodeFrame(0x8, payload.subarray(0, 2)));
          connection.socket.end();
        }
        return;
      }
      if (opcode === 0x9) {
        connection.socket.write(encodeFrame(0xa, payload));
        continue;
      }
      if (opcode === 0x1) void this.onMessage(connection, payload.toString("utf8"));
    }
  }

  private async onMessage(connection: Connection, text: string): Promise<void> {
    const message = JSON.parse(text) as { op: number; d: Json };
    if (message.op === 1) {
      this.identifyMessages.push(message.d);
      if (this.options.closeOnIdentify) {
        this.closeWith(connection, this.options.closeOnIdentify.code, this.options.closeOnIdentify.reason);
        return;
      }
      if (this.options.password) {
        const secret = sha256Base64(`${this.options.password}${this.salt}`);
        const expected = sha256Base64(`${secret}${this.challenge}`);
        if (message.d.authentication !== expected) {
          this.closeWith(connection, 4009, "Authentication failed.");
          return;
        }
      }
      connection.identified = true;
      this.send(connection, { op: 2, d: { negotiatedRpcVersion: this.options.negotiatedRpcVersion ?? 1 } });
      return;
    }
    if (message.op === 6) {
      if (!connection.identified) {
        this.closeWith(connection, 4007, "Not identified.");
        return;
      }
      const requestType = String(message.d.requestType);
      const requestId = String(message.d.requestId);
      const requestData = (message.d.requestData ?? {}) as Json;
      this.requests.push({ requestType, requestData });
      if (this.options.dropOnRequest === requestType) {
        connection.socket.destroy();
        return;
      }
      const delay = this.options.delays?.[requestType];
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      const handler = this.handlers[requestType];
      let response: Json;
      if (!handler) {
        response = { requestType, requestId, requestStatus: { result: false, code: 204, comment: "Your request type is not valid." } };
      } else {
        try {
          const responseData = await handler(requestData, this);
          response = { requestType, requestId, requestStatus: { result: true, code: 100 }, ...(responseData ? { responseData } : {}) };
        } catch (error) {
          const code = error instanceof ObsRequestError ? error.code : 500;
          const comment = error instanceof Error ? error.message : String(error);
          response = { requestType, requestId, requestStatus: { result: false, code, comment } };
        }
      }
      this.send(connection, { op: 7, d: response });
    }
  }
}

/** Temp OBS config root + state dir wired to a fake server, for doctor and CLI tests. */
export interface FakeObsEnv {
  root: string;
  obsConfigRoot: string;
  stateDir: string;
  websocketConfigPath: string;
  cleanup(): Promise<void>;
}

export async function makeFakeObsEnv(wsConfig: Json | null): Promise<FakeObsEnv> {
  const root = await mkdtemp(path.join(os.tmpdir(), "legends-obs-fake-"));
  const obsConfigRoot = path.join(root, "obs-studio");
  const stateDir = path.join(root, "state");
  const wsDir = path.join(obsConfigRoot, "plugin_config", "obs-websocket");
  await mkdir(wsDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  const websocketConfigPath = path.join(wsDir, "config.json");
  if (wsConfig) await writeFile(websocketConfigPath, JSON.stringify(wsConfig), "utf8");
  return {
    root,
    obsConfigRoot,
    stateDir,
    websocketConfigPath,
    cleanup: async () => rm(root, { recursive: true, force: true }),
  };
}
