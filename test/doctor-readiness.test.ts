import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import test from "node:test";
import type { KitConfig } from "../src/config.js";
import { runDoctor } from "../src/doctor.js";
import type { JsonObject } from "../src/types.js";
import { FakeObsServer, makeFakeObsEnv, type FakeObsEnv, type FakeObsOptions } from "./helpers/fake-obs-server.js";

const HDR_AV1_LOG = [
  "10:00:00.000: [obs-nvenc] NVENC version: 12.2 (compiled) / 13.0 (driver), CUDA driver version: 13.00, AV1 supported: true",
  "10:00:00.001: Available Encoders:",
  "10:00:00.002:   Video Encoders:",
  "10:00:00.003: \t- obs_nvenc_av1_tex (NVIDIA NVENC AV1)",
  "10:00:00.004: ==== Startup complete ===============================================",
  "10:00:00.005: output 0:",
  "10:00:00.006: \tname=Fake HDR Panel",
  "10:00:00.007: \tspace=RGB_FULL_G2084_NONE_P2020",
  "10:00:00.008: \trefresh=60",
  "",
].join("\n");

function configFor(env: FakeObsEnv, overrides: Partial<KitConfig> = {}): KitConfig {
  return {
    repoRoot: path.resolve("."),
    obsConfigRoot: env.obsConfigRoot,
    websocketConfigPath: env.websocketConfigPath,
    stateDir: env.stateDir,
    ffprobePath: path.join(env.root, "no-such-ffprobe.exe"),
    dryRun: true,
    requirePrimaryMicrophone: false,
    host: "127.0.0.1",
    ...overrides,
  };
}

function checkNamed(result: JsonObject, name: string): JsonObject {
  const found = (result.checks as JsonObject[]).find((item) => item.name === name);
  assert.ok(found, `doctor check ${name} is present`);
  return found;
}

async function doctorWith(
  options: FakeObsOptions,
  setup: (env: FakeObsEnv, server: FakeObsServer) => Promise<Partial<KitConfig> | void> = async () => undefined,
): Promise<{ result: JsonObject; server: FakeObsServer; env: FakeObsEnv }> {
  const server = await FakeObsServer.start(options);
  const env = await makeFakeObsEnv(server.wsConfig());
  server.state.recordDirectory = env.root;
  try {
    const overrides = (await setup(env, server)) ?? {};
    const result = await runDoctor(configFor(env, overrides));
    return { result, server, env };
  } finally {
    await server.close();
    await env.cleanup();
  }
}

test("doctor passes the hard gate against a healthy authenticated fake OBS", async () => {
  const { result, server } = await doctorWith({ password: "doctor-fake-pw" }, async (env) => {
    await mkdir(path.join(env.obsConfigRoot, "logs"), { recursive: true });
    await writeFile(path.join(env.obsConfigRoot, "logs", "2026-12-09 10-00-00.txt"), HDR_AV1_LOG, "utf8");
  });
  assert.equal(result.ok, true);
  assert.equal(result.hardGate, "pass");
  assert.equal(result.dryRun, true);
  for (const name of ["node", "websocket-config", "websocket-enabled", "websocket-authentication", "authenticated-control"]) {
    assert.equal(checkNamed(result, name).ok, true, name);
  }
  assert.deepEqual(checkNamed(result, "authenticated-control").detail, {
    obsVersion: "31.1.0",
    obsWebSocketVersion: "5.6.0",
    rpcVersion: 1,
  });
  assert.equal(checkNamed(result, "obs-performance").ok, true);
  assert.equal(checkNamed(result, "recording-idle").ok, true);
  assert.equal(checkNamed(result, "primary-microphone").ok, true);
  assert.deepEqual(checkNamed(result, "recording-directory").detail, { configured: true, writable: true });
  assert.equal(checkNamed(result, "nvenc-av1").ok, true);
  const hdr = checkNamed(result, "display-hdr-mode");
  assert.equal(hdr.ok, true);
  assert.equal((hdr.detail as JsonObject).sdrOnHdrFilterAvailable, true);
  assert.equal(checkNamed(result, "single-canvas-operations").ok, true);
  assert.equal(checkNamed(result, "ffprobe").ok, false, "missing ffprobe is reported");
  assert.equal(checkNamed(result, "ffprobe").required, false, "missing ffprobe is advisory only");
  assert.equal(server.requestTypes().includes("StartRecord"), false, "doctor never starts recording");
  assert.equal(server.requestTypes().some((type) => type.startsWith("Set")), false, "doctor is read-only");
});

test("doctor never leaks the websocket password in its result", async () => {
  const { result } = await doctorWith({ password: "pw-must-not-leak-7781" });
  assert.equal(JSON.stringify(result).includes("pw-must-not-leak-7781"), false);
  assert.deepEqual(checkNamed(result, "websocket-config").detail, {
    serverEnabled: true,
    port: (checkNamed(result, "websocket-config").detail as JsonObject).port,
    authenticationRequired: true,
    passwordPresent: true,
  });
});

test("doctor without auth still connects but fails the authentication hard check", async () => {
  const { result } = await doctorWith({});
  assert.equal(checkNamed(result, "authenticated-control").ok, true);
  const auth = checkNamed(result, "websocket-authentication");
  assert.equal(auth.ok, false);
  assert.equal(auth.required, true);
  assert.equal(result.hardGate, "fail");
});

test("doctor reports actionable guidance when the websocket config is missing", async () => {
  const env = await makeFakeObsEnv(null);
  try {
    const result = await runDoctor(configFor(env));
    const cfg = checkNamed(result, "websocket-config");
    assert.equal(cfg.ok, false);
    assert.match(String(cfg.detail), /Tools > WebSocket Server Settings/);
    assert.equal((result.checks as JsonObject[]).some((item) => item.name === "authenticated-control"), false);
    assert.equal(result.hardGate, "fail");
  } finally {
    await env.cleanup();
  }
});

test("doctor reports a corrupt websocket config without throwing", async () => {
  const env = await makeFakeObsEnv(null);
  try {
    await writeFile(env.websocketConfigPath, "{ not json", "utf8");
    const result = await runDoctor(configFor(env));
    assert.equal(checkNamed(result, "websocket-config").ok, false);
    assert.equal(result.ok, false);
  } finally {
    await env.cleanup();
  }
});

test("doctor does not open a socket when the websocket server is disabled", async () => {
  const server = await FakeObsServer.start({});
  const env = await makeFakeObsEnv(server.wsConfig({ server_enabled: false }));
  try {
    const result = await runDoctor(configFor(env));
    assert.equal(checkNamed(result, "websocket-enabled").ok, false);
    assert.equal(server.connectionAttempts, 0);
    assert.equal(result.hardGate, "fail");
  } finally {
    await server.close();
    await env.cleanup();
  }
});

test("doctor names the Safe Mode sentinel when OBS is unreachable", async () => {
  const port = await new Promise<number>((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
  const env = await makeFakeObsEnv({ server_enabled: true, server_port: port, auth_required: true, server_password: "x" });
  try {
    await mkdir(path.join(env.obsConfigRoot, ".sentinel"), { recursive: true });
    await writeFile(path.join(env.obsConfigRoot, ".sentinel", "run_0001"), "", "utf8");
    const result = await runDoctor(configFor(env));
    const control = checkNamed(result, "authenticated-control");
    assert.equal(control.ok, false);
    assert.match(String(control.detail), /Could not connect to OBS WebSocket/);
    assert.match(String(control.detail), /Safe Mode/);
    assert.equal(result.hardGate, "fail");
  } finally {
    await env.cleanup();
  }
});

test("doctor flags an active recording as advisory, not a hard failure", async () => {
  const { result } = await doctorWith({ password: "p", state: { recording: true } });
  const idle = checkNamed(result, "recording-idle");
  assert.equal(idle.ok, false);
  assert.equal(idle.required, false);
  assert.equal(result.hardGate, "pass");
});

test("doctor requires a healthy microphone only when configured to", async () => {
  const muted = { password: "p", state: { micMuted: true } };
  const advisory = await doctorWith(muted);
  assert.equal(checkNamed(advisory.result, "primary-microphone").ok, false);
  assert.equal(advisory.result.hardGate, "pass");

  const required = await doctorWith(muted, async () => ({ requirePrimaryMicrophone: true }));
  const mic = checkNamed(required.result, "primary-microphone");
  assert.equal(mic.ok, false);
  assert.equal(mic.required, true);
  assert.equal((mic.detail as JsonObject).muted, true);
  assert.equal(required.result.hardGate, "fail");
});

test("doctor reports no primary microphone when OBS has no Mic/Aux special input", async () => {
  const { result } = await doctorWith({ password: "p", state: { micInputName: null } }, async () => ({ requirePrimaryMicrophone: true }));
  assert.equal(checkNamed(result, "primary-microphone").ok, false);
  assert.equal(result.hardGate, "fail");
});

test("doctor marks a missing recording directory as not writable", async () => {
  const { result } = await doctorWith({ password: "p" }, async (env, server) => {
    server.state.recordDirectory = path.join(env.root, "does", "not", "exist");
  });
  assert.deepEqual(checkNamed(result, "recording-directory").detail, { configured: true, writable: false });
});

test("doctor flags multiple canvases and an unsupported GetCanvasList", async () => {
  const multi = await doctorWith({ password: "p", state: { canvases: [{ canvasName: "Main" }, { canvasName: "Vertical" }] } });
  const canvas = checkNamed(multi.result, "single-canvas-operations");
  assert.equal(canvas.ok, false);
  assert.equal((canvas.detail as JsonObject).canvasCount, 2);

  const legacy = await doctorWith({ password: "p", state: { canvases: null } });
  const unsupported = checkNamed(legacy.result, "single-canvas-operations");
  assert.equal(unsupported.ok, false);
  assert.match(String(unsupported.detail), /GetCanvasList failed \(204\)/);
});

test("doctor reports SDR displays and missing AV1 support without a log", async () => {
  const { result } = await doctorWith({ password: "p" });
  const av1 = checkNamed(result, "nvenc-av1");
  assert.equal(av1.ok, false);
  assert.equal((av1.detail as JsonObject).obsLogFound, false);
  assert.equal(checkNamed(result, "display-hdr-mode").ok, false);
  assert.equal(result.hardGate, "pass", "hardware capability checks stay advisory");
});

test("doctor treats a failing GetSourceFilterKindList as no HDR filters", async () => {
  const { result } = await doctorWith({
    password: "p",
    handlers: { GetSourceFilterKindList: () => { throw new Error("filters unavailable"); } },
  });
  const hdr = checkNamed(result, "display-hdr-mode");
  assert.equal((hdr.detail as JsonObject).sdrOnHdrFilterAvailable, false);
  assert.equal(checkNamed(result, "authenticated-control").ok, true);
});

test("doctor reports a zero-fps OBS as a performance warning", async () => {
  const { result } = await doctorWith({ password: "p", state: { stats: { activeFps: 0, averageFrameRenderTime: 0, availableDiskSpace: 1 } } });
  assert.equal(checkNamed(result, "obs-performance").ok, false);
  assert.equal(result.hardGate, "pass");
});
