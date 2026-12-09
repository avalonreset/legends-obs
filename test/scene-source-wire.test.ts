// Scene, source, audio and recorder helpers driven over a real loopback
// socket against the fake obs-websocket v5 server (no real OBS).

import assert from "node:assert/strict";
import test from "node:test";
import { buildAudioBindPlan, getAudioInputStatus, getPrimaryMicrophoneStatus } from "../src/audio.js";
import { stopRecordingAndVerifyIdle, waitForRecordStart } from "../src/canary.js";
import { ObsWebSocketClient } from "../src/obs-websocket.js";
import { applyRenameStepsTransactional, type SceneApplyStep } from "../src/vision-switch.js";
import { FakeObsServer, ObsRequestError, type FakeObsOptions } from "./helpers/fake-obs-server.js";

async function withClient(
  options: FakeObsOptions,
  run: (client: ObsWebSocketClient, server: FakeObsServer) => Promise<void>,
): Promise<void> {
  const server = await FakeObsServer.start(options);
  const client = await ObsWebSocketClient.connect("127.0.0.1", server.wsConfig());
  try {
    await run(client, server);
  } finally {
    await client.close();
    await server.close();
  }
}

function rename(id: string, action: "rename_input" | "rename_scene", from: string, to: string): SceneApplyStep {
  return { id, action, from, to, detail: `${from} -> ${to}`, wsSafe: true } as SceneApplyStep;
}

test("scene list, scene items and program scene switch round-trip over the wire", async () => {
  await withClient({}, async (client, server) => {
    const list = await client.request("GetSceneList");
    assert.deepEqual((list.scenes as Array<{ sceneName: string }>).map((scene) => scene.sceneName), ["Panel-AB", "Panel-CD"]);
    const items = await client.request("GetSceneItemList", { sceneName: "Panel-AB" });
    assert.equal((items.sceneItems as Array<{ sourceName: string }>)[0].sourceName, "Display AB");
    await client.request("SetCurrentProgramScene", { sceneName: "Panel-AB" });
    assert.equal((await client.request("GetCurrentProgramScene")).currentProgramSceneName, "Panel-AB");
    assert.equal(server.state.currentProgramScene, "Panel-AB");
  });
});

test("transactional rename applies scene and input renames with readback", async () => {
  await withClient({}, async (client, server) => {
    const applied = await applyRenameStepsTransactional(client, [
      rename("s1", "rename_scene", "Panel-AB", "panel-ab"),
      rename("i1", "rename_input", "Display AB", "panel-ab-capture"),
    ]);
    assert.deepEqual(applied.map((entry) => entry.step), ["s1", "i1"]);
    assert.ok(server.state.scenes.some((scene) => scene.sceneName === "panel-ab"));
    assert.ok(server.state.inputs.some((input) => input.inputName === "panel-ab-capture"));
  });
});

test("transactional rename refuses a missing source before mutating anything", async () => {
  await withClient({}, async (client, server) => {
    await assert.rejects(
      applyRenameStepsTransactional(client, [rename("s1", "rename_scene", "Ghost Scene", "panel-ab")]),
      /Rename source disappeared before apply: Ghost Scene/,
    );
    assert.equal(server.requestTypes().some((type) => type.startsWith("Set")), false);
  });
});

test("transactional rename refuses a colliding target name", async () => {
  await withClient({}, async (client, server) => {
    await assert.rejects(
      applyRenameStepsTransactional(client, [rename("s1", "rename_scene", "Panel-AB", "Panel-CD")]),
      /Rename target already exists: Panel-CD/,
    );
    assert.equal(server.requestTypes().some((type) => type.startsWith("Set")), false);
  });
});

test("transactional rename rolls back completed steps when a later step fails", async () => {
  await withClient({
    handlers: {
      SetInputName: () => {
        throw new ObsRequestError(500, "input rename exploded");
      },
    },
  }, async (client, server) => {
    await assert.rejects(
      applyRenameStepsTransactional(client, [
        rename("s1", "rename_scene", "Panel-AB", "panel-ab"),
        rename("i1", "rename_input", "Display AB", "panel-ab-capture"),
      ]),
      /rollback verified: SetInputName failed \(500\): input rename exploded/,
    );
    assert.deepEqual(server.state.scenes.map((scene) => scene.sceneName), ["Panel-AB", "Panel-CD"]);
    const sceneRenames = server.requests.filter((request) => request.requestType === "SetSceneName");
    assert.deepEqual(sceneRenames.map((request) => request.requestData), [
      { sceneName: "Panel-AB", newSceneName: "panel-ab" },
      { sceneName: "panel-ab", newSceneName: "Panel-AB" },
    ]);
  });
});

test("transactional rename reports an unverified rollback when OBS drops mid-transaction", async () => {
  await withClient({ dropOnRequest: "SetInputName" }, async (client) => {
    await assert.rejects(
      applyRenameStepsTransactional(client, [
        rename("s1", "rename_scene", "Panel-AB", "panel-ab"),
        rename("i1", "rename_input", "Display AB", "panel-ab-capture"),
      ]),
      /rollback was not verified/,
    );
  });
});

test("primary microphone status reads a healthy default-device Mic/Aux", async () => {
  await withClient({}, async (client) => {
    const status = await getPrimaryMicrophoneStatus(client);
    assert.equal(status.ok, true);
    assert.equal(status.inputName, "Mic/Aux");
    assert.equal(status.followsWindowsDefault, true);
    assert.deepEqual(status.routedTracks, [1]);
  });
});

test("audio status is unhealthy when the mic has no routed tracks or zero volume", async () => {
  await withClient({ state: { micTracks: { "1": false }, micVolumeMul: 0 } }, async (client) => {
    const status = await getAudioInputStatus(client, "Mic/Aux");
    assert.equal(status.ok, false);
    assert.deepEqual(status.routedTracks, []);
    assert.equal(status.inputVolumeMul, 0);
  });
});

test("audio status is unhealthy when the bound device disappeared", async () => {
  await withClient({ state: { micDeviceId: "{unplugged-mic}" } }, async (client) => {
    const status = await getAudioInputStatus(client, "Mic/Aux");
    assert.equal(status.ok, false);
    assert.equal(status.available, false);
    assert.equal(status.configuredDeviceName, null);
  });
});

test("audio bind plan targets the matching device without mutating OBS", async () => {
  await withClient({}, async (client, server) => {
    const plan = await buildAudioBindPlan(client, "Mic/Aux", "studio usb");
    assert.equal(plan.noOp, false);
    assert.deepEqual(plan.change, { setting: "device_id", before: "default", after: "{studio-usb}" });
    assert.equal(server.requestTypes().includes("SetInputSettings"), false);
  });
});

test("recorder start/stop helpers drive the fake recorder through a full cycle", async () => {
  await withClient({}, async (client, server) => {
    await client.request("StartRecord");
    const active = await waitForRecordStart(client, 1_000, 5);
    assert.equal(active.outputActive, true);
    await assert.rejects(client.request("StartRecord"), /StartRecord failed \(500\): Recording is already active/);
    await stopRecordingAndVerifyIdle(client, 30, 5);
    assert.equal(server.state.recording, false);
    assert.equal(server.requestTypes().filter((type) => type === "StopRecord").length, 1);
  });
});

test("recorder cleanup surfaces a transport drop instead of claiming idle", async () => {
  await withClient({ state: { recording: true }, dropOnRequest: "StopRecord" }, async (client, server) => {
    await assert.rejects(stopRecordingAndVerifyIdle(client, 30, 5), /closed before pending requests completed|transport error|not open/);
    assert.equal(server.state.recording, true, "fake recorder is still active; caller must not assume idle");
  });
});
