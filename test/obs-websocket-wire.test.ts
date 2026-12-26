import assert from "node:assert/strict";
import { createServer } from "node:net";
import test from "node:test";
import { assertOutputsIdle, getOutputActivity, ObsWebSocketClient } from "../src/obs-websocket.js";
import { FakeObsServer } from "./helpers/fake-obs-server.js";

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function withServer(
  options: Parameters<typeof FakeObsServer.start>[0],
  run: (server: FakeObsServer) => Promise<void>,
): Promise<void> {
  const server = await FakeObsServer.start(options);
  try {
    await run(server);
  } finally {
    await server.close();
  }
}

test("connect identifies over rpcVersion 1 without auth and serves requests", async () => {
  await withServer({}, async (server) => {
    const client = await ObsWebSocketClient.connect("127.0.0.1", server.wsConfig());
    try {
      const version = await client.request("GetVersion");
      assert.equal(version.obsWebSocketVersion, "5.6.0");
      assert.equal(server.identifyMessages.length, 1);
      assert.deepEqual(server.identifyMessages[0], { rpcVersion: 1, eventSubscriptions: 0 });
    } finally {
      await client.close();
    }
  });
});

test("connect answers the v5 auth challenge with the documented SHA-256 scheme", async () => {
  await withServer({ password: "hunter2-fake" }, async (server) => {
    const client = await ObsWebSocketClient.connect("127.0.0.1", server.wsConfig());
    try {
      assert.equal(typeof server.identifyMessages[0].authentication, "string");
      assert.deepEqual(server.closeCodesSent, []);
      assert.equal((await client.request("GetRecordStatus")).outputActive, false);
    } finally {
      await client.close();
    }
  });
});

test("wrong password is rejected by the server (4009) and connect fails closed", async () => {
  await withServer({ password: "right-password" }, async (server) => {
    await assert.rejects(
      ObsWebSocketClient.connect("127.0.0.1", server.wsConfig({ server_password: "wrong-password" }), 400),
      /OBS WebSocket authentication failed \(4009\)/,
    );
    assert.deepEqual(server.closeCodesSent, [4009]);
    assert.equal(server.requests.length, 0, "no request may be sent after a failed identify");
  });
});

test("wrong password surfaces a specific authentication error instead of the identify timeout", async () => {
  await withServer({ password: "right-password" }, async (server) => {
    const started = Date.now();
    await assert.rejects(
      ObsWebSocketClient.connect("127.0.0.1", server.wsConfig({ server_password: "wrong-password" }), 2_000),
      /OBS WebSocket authentication failed \(4009\)/,
    );
    assert.ok(Date.now() - started < 1_000, "auth failure should not wait for the identify timeout");
  });
});

test("wrong password error never echoes the configured password", async () => {
  await withServer({ password: "right-password" }, async (server) => {
    await assert.rejects(
      ObsWebSocketClient.connect("127.0.0.1", server.wsConfig({ server_password: "wrong-password" }), 2_000),
      (error: Error) => !error.message.includes("wrong-password") && !error.message.includes("right-password"),
    );
  });
});

test("invalid identify timeout is refused before opening any socket", async () => {
  await withServer({}, async (server) => {
    await assert.rejects(
      ObsWebSocketClient.connect("127.0.0.1", server.wsConfig(), 0),
      /Invalid OBS WebSocket identify timeout/,
    );
    await assert.rejects(
      ObsWebSocketClient.connect("127.0.0.1", server.wsConfig(), Number.NaN),
      /Invalid OBS WebSocket identify timeout/,
    );
    assert.equal(server.connectionAttempts, 0);
  });
});

test("non-4009 close during identify reports close code and reason", async () => {
  await withServer({
    closeOnIdentify: { code: 4000, reason: "Unsupported" },
  }, async (server) => {
    await assert.rejects(
      ObsWebSocketClient.connect("127.0.0.1", server.wsConfig(), 1_000),
      /closed during identify \(code 4000: Unsupported\)/,
    );
  });
});

test("auth_required without a configured password is refused before any socket opens", async () => {
  await withServer({ password: "set-on-server" }, async (server) => {
    await assert.rejects(
      ObsWebSocketClient.connect("127.0.0.1", { server_enabled: true, server_port: server.port, auth_required: true }),
      /authentication is enabled but no password is configured/,
    );
    assert.equal(server.connectionAttempts, 0);
  });
});

test("server password challenge is ignored when auth is not required by config", async () => {
  await withServer({ password: "server-only" }, async (server) => {
    await assert.rejects(
      ObsWebSocketClient.connect("127.0.0.1", server.wsConfig({ auth_required: false, server_password: undefined }), 400),
      /OBS WebSocket authentication failed \(4009\)/,
    );
    assert.equal(server.identifyMessages[0].authentication, undefined, "no auth string sent without config consent");
    assert.deepEqual(server.closeCodesSent, [4009]);
  });
});

test("malformed auth salt/challenge is refused without sending Identify", async () => {
  await withServer(
    { password: "pw", helloAuthentication: { salt: "bad salt with spaces", challenge: "ok-challenge" } },
    async (server) => {
      await assert.rejects(
        ObsWebSocketClient.connect("127.0.0.1", server.wsConfig()),
        /malformed authentication salt or challenge/,
      );
      assert.equal(server.identifyMessages.length, 0);
    },
  );
});

test("unsupported offered rpcVersion is refused", async () => {
  await withServer({ rpcVersion: 0 }, async (server) => {
    await assert.rejects(
      ObsWebSocketClient.connect("127.0.0.1", server.wsConfig()),
      /does not offer supported RPC version 1 \(offered 0\)/,
    );
    assert.equal(server.identifyMessages.length, 0);
  });
});

test("unexpected negotiatedRpcVersion is refused", async () => {
  await withServer({ negotiatedRpcVersion: 2 }, async (server) => {
    await assert.rejects(
      ObsWebSocketClient.connect("127.0.0.1", server.wsConfig()),
      /negotiated unsupported RPC version 2/,
    );
  });
});

test("silent server (no Hello) times out the identify window", async () => {
  await withServer({ silent: true }, async (server) => {
    await assert.rejects(
      ObsWebSocketClient.connect("127.0.0.1", server.wsConfig(), 150),
      /Timed out identifying with OBS WebSocket/,
    );
  });
});

test("identify timeout closes the half-open socket", async () => {
  await withServer({ silent: true }, async (server) => {
    await assert.rejects(ObsWebSocketClient.connect("127.0.0.1", server.wsConfig(), 150), /Timed out/);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(server.openConnections, 0);
  });
});

test("per-request timeout is injectable and rejects a slow request without breaking the client", async () => {
  await withServer({ delays: { GetStats: 500 } }, async (server) => {
    const client = await ObsWebSocketClient.connect("127.0.0.1", server.wsConfig(), 2_000, { requestTimeoutMs: 100 });
    try {
      const started = Date.now();
      await assert.rejects(client.request("GetStats"), /GetStats timed out/);
      assert.ok(Date.now() - started < 400, "injected request timeout must fire well before the 8 s default");
      const version = await client.request("GetVersion");
      assert.equal(typeof version.obsWebSocketVersion, "string", "client stays usable after a request timeout");
    } finally {
      await client.close();
    }
  });
});

test("invalid injected request timeout is refused before any socket opens", async () => {
  await withServer({}, async (server) => {
    for (const requestTimeoutMs of [0, -1, Number.NaN]) {
      await assert.rejects(
        ObsWebSocketClient.connect("127.0.0.1", server.wsConfig(), 2_000, { requestTimeoutMs }),
        /Invalid OBS WebSocket request timeout/,
      );
    }
    assert.equal(server.connectionAttempts, 0);
  });
});

test("connection refused reports the loopback host and port", async () => {
  const port = await freePort();
  await assert.rejects(
    ObsWebSocketClient.connect("127.0.0.1", { server_enabled: true, server_port: port, auth_required: false }, 2_000),
    new RegExp(`Could not connect to OBS WebSocket on 127\\.0\\.0\\.1:${port}`),
  );
});

test("disabled server, invalid port and non-loopback host are refused without a socket", async () => {
  await withServer({}, async (server) => {
    await assert.rejects(ObsWebSocketClient.connect("127.0.0.1", server.wsConfig({ server_enabled: false })), /server is disabled/);
    await assert.rejects(ObsWebSocketClient.connect("127.0.0.1", server.wsConfig({ server_port: 70000 })), /Invalid OBS WebSocket server_port/);
    await assert.rejects(ObsWebSocketClient.connect("192.168.1.20", server.wsConfig()), /Refusing non-loopback/);
    assert.equal(server.connectionAttempts, 0);
  });
});

test("localhost is accepted as a loopback alias", async () => {
  await withServer({}, async (server) => {
    // localhost may resolve to ::1 first; the fake binds 127.0.0.1 only, so accept either outcome
    // but require that the host was not refused as non-loopback.
    try {
      const client = await ObsWebSocketClient.connect("localhost", server.wsConfig(), 2_000);
      await client.close();
    } catch (error) {
      assert.doesNotMatch(String(error), /non-loopback/);
    }
  });
});

test("out-of-order responses are correlated by requestId", async () => {
  await withServer({ delays: { GetStats: 120 } }, async (server) => {
    const client = await ObsWebSocketClient.connect("127.0.0.1", server.wsConfig());
    try {
      const order: string[] = [];
      const [stats, version] = await Promise.all([
        client.request("GetStats").then((value) => { order.push("GetStats"); return value; }),
        client.request("GetVersion").then((value) => { order.push("GetVersion"); return value; }),
      ]);
      assert.deepEqual(order, ["GetVersion", "GetStats"]);
      assert.equal(stats.activeFps, 60);
      assert.equal(version.rpcVersion, 1);
    } finally {
      await client.close();
    }
  });
});

test("failed requests reject with request type, status code and comment", async () => {
  await withServer({}, async (server) => {
    const client = await ObsWebSocketClient.connect("127.0.0.1", server.wsConfig());
    try {
      await assert.rejects(client.request("StopRecord"), /StopRecord failed \(501\): Recording is not active\./);
      await assert.rejects(client.request("NoSuchRequest"), /NoSuchRequest failed \(204\)/);
      await assert.rejects(
        client.request("SetCurrentProgramScene", { sceneName: "Missing" }),
        /SetCurrentProgramScene failed \(600\)/,
      );
    } finally {
      await client.close();
    }
  });
});

test("non-JSON frames and unknown requestIds are ignored after identify", async () => {
  await withServer({}, async (server) => {
    const client = await ObsWebSocketClient.connect("127.0.0.1", server.wsConfig());
    try {
      server.sendRawToAll("not json at all");
      server.sendRawToAll(JSON.stringify({ op: 7, d: { requestId: "9999", requestType: "GetVersion", requestStatus: { result: true } } }));
      server.sendRawToAll(JSON.stringify({ op: 5, d: { eventType: "RecordStateChanged" } }));
      assert.equal((await client.request("GetRecordStatus")).outputActive, false);
    } finally {
      await client.close();
    }
  });
});

test("an abrupt drop rejects in-flight requests and later requests fail fast", async () => {
  await withServer({ dropOnRequest: "GetStats" }, async (server) => {
    const client = await ObsWebSocketClient.connect("127.0.0.1", server.wsConfig());
    await assert.rejects(client.request("GetStats"), /closed before pending requests completed|transport error/);
    await assert.rejects(client.request("GetVersion"), /OBS WebSocket is not open/);
    await client.close();
  });
});

test("reconnect after OBS drops: a fresh connect to the same server works", async () => {
  await withServer({}, async (server) => {
    const first = await ObsWebSocketClient.connect("127.0.0.1", server.wsConfig());
    assert.equal((await first.request("GetVersion")).rpcVersion, 1);
    server.dropAll();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await assert.rejects(first.request("GetVersion"), /not open/);
    await first.close();

    const second = await ObsWebSocketClient.connect("127.0.0.1", server.wsConfig());
    try {
      assert.equal((await second.request("GetVersion")).rpcVersion, 1);
      assert.equal(server.connectionAttempts, 2);
    } finally {
      await second.close();
    }
  });
});

test("reconnect after OBS restarts on the same port with new auth", async () => {
  const first = await FakeObsServer.start({});
  const port = first.port;
  const client = await ObsWebSocketClient.connect("127.0.0.1", first.wsConfig());
  await first.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await assert.rejects(client.request("GetVersion"), /not open/);
  await client.close();

  const restarted = await FakeObsServer.start({ port, password: "rotated" });
  try {
    await assert.rejects(
      ObsWebSocketClient.connect("127.0.0.1", { server_enabled: true, server_port: port, auth_required: false }, 300),
      /OBS WebSocket authentication failed \(4009\)/,
    );
    const fresh = await ObsWebSocketClient.connect("127.0.0.1", restarted.wsConfig());
    assert.equal((await fresh.request("GetRecordStatus")).outputActive, false);
    await fresh.close();
  } finally {
    await restarted.close();
  }
});

test("close() is idempotent and resolves when the server already went away", async () => {
  await withServer({}, async (server) => {
    const client = await ObsWebSocketClient.connect("127.0.0.1", server.wsConfig());
    await client.close();
    await client.close();
    for (let attempt = 0; attempt < 20 && server.openConnections > 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(server.openConnections, 0, "server sees the clean close handshake");

    const dropped = await ObsWebSocketClient.connect("127.0.0.1", server.wsConfig());
    server.dropAll();
    const started = Date.now();
    await dropped.close();
    assert.ok(Date.now() - started < 1_000, "close() after a server drop must not hang");
  });
});

test("getOutputActivity maps a 604 replay buffer to inactive over the wire", async () => {
  await withServer({ state: { replayBufferAvailable: false, streaming: true } }, async (server) => {
    const client = await ObsWebSocketClient.connect("127.0.0.1", server.wsConfig());
    try {
      assert.deepEqual(await getOutputActivity(client), {
        recording: false,
        streaming: true,
        replayBuffer: false,
        virtualCamera: false,
      });
      await assert.rejects(assertOutputsIdle(client), /outputs are active: streaming/);
    } finally {
      await client.close();
    }
  });
});

test("getOutputActivity propagates non-604 status failures", async () => {
  await withServer(
    { handlers: { GetVirtualCamStatus: () => { throw new Error("virtualcam exploded"); } } },
    async (server) => {
      const client = await ObsWebSocketClient.connect("127.0.0.1", server.wsConfig());
      try {
        await assert.rejects(getOutputActivity(client), /GetVirtualCamStatus failed \(500\): virtualcam exploded/);
      } finally {
        await client.close();
      }
    },
  );
});
