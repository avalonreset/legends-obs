// End-to-end CLI tests: the real legends-obs entrypoint runs as a child
// process and talks to the in-process fake obs-websocket v5 server.
// No real OBS, no screen capture, all state in a temp directory.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { FakeObsServer, makeFakeObsEnv, type FakeObsEnv, type FakeObsOptions } from "./helpers/fake-obs-server.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = path.join(repoRoot, "src", "index.ts");

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
  json: Record<string, unknown> | null;
}

function runCli(env: FakeObsEnv, args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", entry, ...args], {
      cwd: repoRoot,
      env: {
        ...process.env,
        LEGENDS_OBS_CONFIG_ROOT: env.obsConfigRoot,
        LEGENDS_OBS_STATE_DIR: env.stateDir,
        LEGENDS_OBS_FFPROBE_PATH: path.join(env.root, "no-such-ffprobe.exe"),
        LEGENDS_OBS_DRY_RUN: "true",
        LEGENDS_OBS_REQUIRE_PRIMARY_MICROPHONE: "false",
        ...extraEnv,
      },
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out: ${args.join(" ")}\n${stderr}`));
    }, 45_000);
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      let json: Record<string, unknown> | null = null;
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop();
      if (line) {
        try { json = JSON.parse(line) as Record<string, unknown>; } catch { json = null; }
      }
      resolve({ code, stdout, stderr, json });
    });
  });
}

const LIVE = { LEGENDS_OBS_DRY_RUN: "false" };

async function withFake(
  options: FakeObsOptions,
  run: (server: FakeObsServer, env: FakeObsEnv) => Promise<void>,
): Promise<void> {
  const server = await FakeObsServer.start({ password: "cli-fake-pw", ...options });
  const env = await makeFakeObsEnv(server.wsConfig());
  try {
    await run(server, env);
  } finally {
    await server.close();
    await env.cleanup();
  }
}

test("CLI status reads version, profile, activity and recording from the fake OBS", async () => {
  await withFake({}, async (server, env) => {
    const result = await runCli(env, ["status"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.json?.ok, true);
    assert.equal((result.json?.version as Record<string, unknown>).obsWebSocketVersion, "5.6.0");
    assert.equal(result.json?.profile, "Legends");
    assert.deepEqual(result.json?.activity, { recording: false, streaming: false, replayBuffer: false, virtualCamera: false });
    assert.equal(result.stdout.includes("cli-fake-pw"), false, "password never printed");
    assert.equal(server.requestTypes().some((type) => type.startsWith("Set") || type === "StartRecord"), false);
  });
});

test("CLI record:status reports idle without mutating", async () => {
  await withFake({}, async (server, env) => {
    const result = await runCli(env, ["record:status"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal((result.json?.status as Record<string, unknown>).outputActive, false);
    assert.equal(server.requestTypes().includes("StartRecord"), false);
  });
});

test("CLI record:start stays a dry-run preview by default (exit 5, no StartRecord)", async () => {
  await withFake({}, async (server, env) => {
    const result = await runCli(env, ["record:start", "--confirm"]);
    assert.equal(result.code, 5);
    assert.equal(result.json?.mutation, false);
    assert.equal(result.json?.dryRun, true);
    assert.equal(server.requestTypes().includes("StartRecord"), false);
    assert.equal(server.state.recording, false);
  });
});

test("CLI record:start without --confirm is a preview even when dry-run is off", async () => {
  await withFake({}, async (server, env) => {
    const result = await runCli(env, ["record:start"], LIVE);
    assert.equal(result.code, 5);
    assert.equal(result.json?.confirmed, false);
    assert.equal(server.requestTypes().includes("StartRecord"), false);
  });
});

function diskReceiptPath(env: FakeObsEnv, reportedPath: unknown): string {
  return path.join(env.stateDir, "receipts", path.basename(String(reportedPath)));
}

test("CLI record:start starts, waits for active readback and writes a receipt", async () => {
  await withFake({}, async (server, env) => {
    const result = await runCli(env, ["record:start", "--confirm"], LIVE);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.json?.ok, true);
    assert.equal(server.state.recording, true);
    const types = server.requestTypes();
    assert.ok(types.indexOf("StartRecord") > types.indexOf("GetStreamStatus"), "idle check precedes StartRecord");
    assert.ok(types.lastIndexOf("GetRecordStatus") > types.indexOf("StartRecord"), "active state is read back");
    const receipt = JSON.parse(await readFile(diskReceiptPath(env, result.json?.receiptPath), "utf8")) as Record<string, unknown>;
    assert.equal(receipt.command, "record:start");
    assert.equal((receipt.status as Record<string, unknown>).outputActive, true);
  });
});

test("CLI record:start refuses while another output is active", async () => {
  await withFake({ state: { streaming: true } }, async (server, env) => {
    const result = await runCli(env, ["record:start", "--confirm"], LIVE);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Refusing profile mutation while outputs are active: streaming/);
    assert.equal(server.requestTypes().includes("StartRecord"), false);
  });
});

test("CLI record:start refuses an unhealthy microphone when required", async () => {
  await withFake({ state: { micMuted: true } }, async (server, env) => {
    const result = await runCli(env, ["record:start", "--confirm", "--require-microphone"], LIVE);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Primary Mic\/Aux is not recording-ready/);
    assert.equal(server.requestTypes().includes("StartRecord"), false);
  });
});

test("CLI record:start tolerates a lost StartRecord response when recording becomes active", async () => {
  await withFake({
    handlers: {
      StartRecord: (_data, server) => {
        server.state.recording = true;
        throw new Error("response lost in transit");
      },
    },
  }, async (server, env) => {
    const result = await runCli(env, ["record:start", "--confirm"], LIVE);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.json?.ok, true);
    assert.equal(server.state.recording, true);
  });
});

test("CLI record:stop on an idle recorder is a no-op", async () => {
  await withFake({}, async (server, env) => {
    const result = await runCli(env, ["record:stop", "--confirm"], LIVE);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.json?.noOp, true);
    assert.equal(server.requestTypes().includes("StopRecord"), false);
  });
});

test("CLI record:stop dry-run never sends StopRecord", async () => {
  await withFake({ state: { recording: true } }, async (server, env) => {
    const result = await runCli(env, ["record:stop", "--confirm"]);
    assert.equal(result.code, 5);
    assert.equal(server.requestTypes().includes("StopRecord"), false);
    assert.equal(server.state.recording, true);
  });
});

test("CLI record:stop returns the OBS output path and records it in the receipt", async () => {
  await withFake({ state: { recording: true } }, async (server, env) => {
    server.state.nextOutputPath = path.join(env.root, "recordings", "2026-12-09 10-00-00.mkv");
    const result = await runCli(env, ["record:stop", "--confirm"], LIVE);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(server.state.recording, false);
    const receipt = JSON.parse(await readFile(diskReceiptPath(env, result.json?.receiptPath), "utf8")) as Record<string, unknown>;
    assert.equal(receipt.command, "record:stop");
    // Both stdout and receipt go through the same redactor; on Windows a C:\Users\<name> prefix becomes %USERPROFILE%.
    assert.equal(receipt.outputPath, result.json?.outputPath);
    assert.match(String(result.json?.outputPath), /2026-12-09 10-00-00\.mkv$/);
  });
});

test("CLI record:stop redacts the Windows user profile from output paths", async () => {
  await withFake({ state: { recording: true, nextOutputPath: "C:\\Users\\someone\\Videos\\take-01.mkv" } }, async (_server, env) => {
    const result = await runCli(env, ["record:stop", "--confirm"], LIVE);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.json?.outputPath, "%USERPROFILE%\\Videos\\take-01.mkv");
    assert.equal(result.stdout.includes("someone"), false);
    const receipt = await readFile(diskReceiptPath(env, result.json?.receiptPath), "utf8");
    assert.equal(receipt.includes("someone"), false, "receipt is redacted too");
  });
});

test("CLI live command fails closed with a clear error when OBS is down", async () => {
  const server = await FakeObsServer.start({});
  const env = await makeFakeObsEnv(server.wsConfig());
  await server.close();
  try {
    const result = await runCli(env, ["record:status"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Could not connect to OBS WebSocket on 127\.0\.0\.1:/);
  } finally {
    await env.cleanup();
  }
});

test("CLI doctor exits 0 on a healthy fake and 1 when auth is missing", async () => {
  await withFake({}, async (server, env) => {
    const offline = await runCli(env, ["doctor", "--offline"]);
    assert.equal(offline.code, 0, offline.stderr);
    assert.equal(server.connectionAttempts, 0, "doctor --offline opens zero sockets");
    const ok = await runCli(env, ["doctor"]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(ok.json?.hardGate, "pass");
  });
  const server = await FakeObsServer.start({});
  const env = await makeFakeObsEnv(server.wsConfig());
  try {
    const failed = await runCli(env, ["doctor"]);
    assert.equal(failed.code, 1);
    assert.equal(failed.json?.hardGate, "fail");
  } finally {
    await server.close();
    await env.cleanup();
  }
});

const CANONICAL = {
  scenes: [
    { sceneName: "panel-ab", sceneUuid: "scene-ab", sceneIndex: 1 },
    { sceneName: "panel-cd", sceneUuid: "scene-cd", sceneIndex: 0 },
  ],
  sceneItems: { "panel-ab": [], "panel-cd": [] },
  currentProgramScene: "panel-cd",
};

test("CLI vision-switch:tick dry-run plans a scene cut without SetCurrentProgramScene", async () => {
  await withFake({ state: CANONICAL }, async (server, env) => {
    const result = await runCli(env, ["vision-switch:tick", "--panel", "A"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.json?.cut, false);
    assert.equal((result.json?.plan as Record<string, unknown>).targetScene, "panel-ab");
    assert.equal(server.requestTypes().includes("SetCurrentProgramScene"), false);
    assert.equal(server.state.currentProgramScene, "panel-cd");
  });
});

test("CLI vision-switch:tick cuts scenes only when armed, live and confirmed (after hysteresis)", async () => {
  await withFake({ state: CANONICAL }, async (server, env) => {
    const arm = await runCli(env, ["vision-switch:arm"]);
    assert.equal(arm.code, 0, arm.stderr);
    let cut = false;
    for (let attempt = 0; attempt < 4 && !cut; attempt += 1) {
      const tick = await runCli(env, ["vision-switch:tick", "--panel", "A", "--confirm"], LIVE);
      assert.equal(tick.code, 0, tick.stderr);
      cut = tick.json?.cut === true;
    }
    assert.equal(cut, true);
    assert.equal(server.state.currentProgramScene, "panel-ab");
    const sets = server.requests.filter((request) => request.requestType === "SetCurrentProgramScene");
    assert.equal(sets.length, 1);
    assert.deepEqual(sets[0].requestData, { sceneName: "panel-ab" });
  });
});

test("CLI vision-switch:tick never cuts while recording is active", async () => {
  await withFake({ state: { ...CANONICAL, recording: true } }, async (server, env) => {
    await runCli(env, ["vision-switch:arm"]);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const tick = await runCli(env, ["vision-switch:tick", "--panel", "A", "--confirm"], LIVE);
      assert.equal(tick.code, 0, tick.stderr);
      assert.equal(tick.json?.cut, false);
    }
    assert.equal(server.requestTypes().includes("SetCurrentProgramScene"), false);
    assert.equal(server.state.currentProgramScene, "panel-cd");
  });
});
