import { afterEach, describe, expect, test } from "bun:test";
import {
  type PeerMessage,
  PeerManager,
  type RelayFallbackInfo,
} from "./PeerManager";
import { FakeRTCPeerConnection, installFakeWebRTC } from "./webrtcFakes";

type RelayCall = {
  peerId: string;
  undelivered: PeerMessage[];
  info: RelayFallbackInfo;
};

function makeManager(
  selfId: string,
  {
    unavailable = false,
    openTimeoutMs = 5,
    gatherQuietMs = 5,
    gatherMaxMs = 40,
    restartJitterMs = 0,
  } = {}
) {
  const restore = installFakeWebRTC({ unavailable });
  cleanups.push(restore);

  const signals: { target: string; payload: unknown }[] = [];
  const messages: { from: string; message: PeerMessage }[] = [];
  const relays: RelayCall[] = [];

  const manager = new PeerManager(
    selfId,
    {
      onSignal: (target, payload) => signals.push({ target, payload }),
      onMessage: (from, message) => messages.push({ from, message }),
      onRelay: (peerId, undelivered, info) =>
        relays.push({ peerId, undelivered, info }),
    },
    { openTimeoutMs, gatherQuietMs, gatherMaxMs, restartJitterMs }
  );
  cleanups.push(() => manager.destroy());

  return { manager, signals, messages, relays };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) {
    cleanups.pop()?.();
  }
});

const lastConnection = () => FakeRTCPeerConnection.instances.at(-1)!;
const MSG: PeerMessage = { name: "VOTE", data: { vote: "5" } };

describe("dialing rule", () => {
  test("the lower self id dials: it creates the data channel", () => {
    const { manager } = makeManager("aaa");
    manager.connect("zzz");

    expect(lastConnection().channels).toHaveLength(1);
  });

  test("the higher self id answers: no channel until ondatachannel", () => {
    const { manager } = makeManager("zzz");
    manager.connect("aaa");

    expect(lastConnection().channels).toHaveLength(0);
    expect(manager.isOpen("aaa")).toBe(false);

    lastConnection().simulateRemoteChannel().simulateOpen();
    expect(manager.isOpen("aaa")).toBe(true);
  });

  test("connect is idempotent and never dials itself", () => {
    const { manager } = makeManager("aaa");
    manager.connect("aaa");
    expect(FakeRTCPeerConnection.instances).toHaveLength(0);

    manager.connect("bbb");
    manager.connect("bbb");
    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    expect(manager.snapshot()).toHaveLength(1);
  });
});

describe("send queue", () => {
  test("messages queue while connecting and flush in order on open", () => {
    const { manager } = makeManager("aaa");
    manager.connect("bbb");
    const channel = lastConnection().channels[0];

    expect(manager.send("bbb", { name: "A", data: {} })).toBe(true);
    expect(manager.send("bbb", { name: "B", data: {} })).toBe(true);
    expect(channel.sent).toHaveLength(0);

    channel.simulateOpen();

    expect(channel.sent.map((raw) => JSON.parse(raw).name)).toEqual([
      "A",
      "B",
    ]);

    manager.send("bbb", { name: "C", data: {} });
    expect(channel.sent).toHaveLength(3);
  });

  test("send returns false for an unknown peer", () => {
    const { manager } = makeManager("aaa");
    expect(manager.send("nobody", MSG)).toBe(false);
  });

  test("incoming channel messages reach onMessage", () => {
    const { manager, messages } = makeManager("aaa");
    manager.connect("bbb");
    const channel = lastConnection().channels[0];
    channel.simulateOpen();

    channel.simulateMessage(JSON.stringify(MSG));

    expect(messages).toEqual([{ from: "bbb", message: MSG }]);
  });
});

describe("relay fallback", () => {
  test("open timeout flips the peer to relay and hands back the queue", async () => {
    const { manager, relays } = makeManager("aaa", { openTimeoutMs: 2 });
    manager.connect("bbb");
    manager.send("bbb", MSG);

    await Bun.sleep(10);

    expect(relays).toHaveLength(1);
    expect(relays[0].peerId).toBe("bbb");
    expect(relays[0].info.reason).toBe("timeout");
    expect(relays[0].undelivered).toEqual([MSG]);

    expect(manager.send("bbb", MSG)).toBe(false);
    expect(manager.broadcast(MSG)).toBe(true);
    expect(manager.snapshot()[0].transport).toBe("relay");
  });

  test("connection failure triggers the fallback", () => {
    const { manager, relays } = makeManager("aaa", { openTimeoutMs: 60_000 });
    manager.connect("bbb");

    lastConnection().simulateFailure();

    expect(relays).toHaveLength(1);
    expect(relays[0].info.reason).toBe("connection_failed");
  });

  test("a closing channel triggers the fallback", () => {
    const { manager, relays } = makeManager("aaa", { openTimeoutMs: 60_000 });
    manager.connect("bbb");
    const channel = lastConnection().channels[0];
    channel.simulateOpen();

    channel.close();

    expect(relays).toHaveLength(1);
    expect(relays[0].info.reason).toBe("channel_closed");
  });

  test("a reopened channel returns the peer to p2p", async () => {
    const { manager } = makeManager("aaa", { openTimeoutMs: 2 });
    manager.connect("bbb");
    const channel = lastConnection().channels[0];

    await Bun.sleep(10);
    expect(manager.snapshot()[0].transport).toBe("relay");

    channel.simulateOpen();

    expect(manager.snapshot()[0].transport).toBe("p2p");
    expect(manager.send("bbb", MSG)).toBe(true);
  });

  test("WebRTC unavailable: peers are relay-born and broadcast still relays", () => {
    const { manager, relays } = makeManager("aaa", { unavailable: true });
    manager.connect("bbb");

    expect(relays).toHaveLength(1);
    expect(relays[0].info.reason).toBe("webrtc_unavailable");
    expect(manager.send("bbb", MSG)).toBe(false);
    expect(manager.broadcast(MSG)).toBe(true);
    expect(manager.snapshot()[0].transport).toBe("relay");
  });
});

describe("ICE restart cap", () => {
  test("caps ICE restarts, then tears the connection down to stop signaling", () => {
    const { manager } = makeManager("aaa", { openTimeoutMs: 60_000 });
    manager.connect("bbb");
    const connection = lastConnection();

    // First failure: relay covers the gap and we retry once.
    connection.simulateFailure();
    expect(connection.restartIceCount).toBe(1);
    expect(connection.connectionState).toBe("failed");

    // Second failure: retry budget spent, so the connection is torn down — no
    // further ICE restart, handlers detached so it stops emitting signaling.
    connection.simulateFailure();
    expect(connection.restartIceCount).toBe(1);
    expect(connection.connectionState).toBe("closed");
    expect(connection.onicecandidate).toBeNull();
    expect(connection.onnegotiationneeded).toBeNull();

    // The peer stays tracked and relayed; broadcast still routes it over Ably.
    expect(manager.snapshot()[0].transport).toBe("relay");
    expect(manager.broadcast(MSG)).toBe(true);
  });

  test("a clean reopen restores the ICE-restart budget", () => {
    const { manager } = makeManager("aaa", { openTimeoutMs: 60_000 });
    manager.connect("bbb");
    const connection = lastConnection();
    const channel = connection.channels[0];

    connection.simulateFailure();
    expect(connection.restartIceCount).toBe(1);

    // A successful open resets the budget, so a later failure retries again
    // rather than abandoning the connection.
    channel.simulateOpen();
    connection.simulateFailure();

    expect(connection.restartIceCount).toBe(2);
    expect(connection.connectionState).toBe("failed");
  });
});

describe("ICE restart jitter", () => {
  const JITTERED = { openTimeoutMs: 60_000, restartJitterMs: 10 };

  test("the restart waits a random delay while relay covers the gap", async () => {
    const { manager, relays } = makeManager("aaa", JITTERED);
    manager.connect("bbb");
    const connection = lastConnection();

    connection.simulateFailure();

    expect(relays).toHaveLength(1);
    expect(connection.restartIceCount).toBe(0);

    await Bun.sleep(25);
    expect(connection.restartIceCount).toBe(1);
  });

  test("a channel that reopens first cancels the pending restart", async () => {
    const { manager } = makeManager("aaa", JITTERED);
    manager.connect("bbb");
    const connection = lastConnection();

    connection.simulateFailure();
    connection.channels[0].simulateOpen();
    await Bun.sleep(25);

    expect(connection.restartIceCount).toBe(0);
  });

  test("disconnect cancels the pending restart", async () => {
    const { manager } = makeManager("aaa", JITTERED);
    manager.connect("bbb");
    const connection = lastConnection();

    connection.simulateFailure();
    manager.disconnect("bbb");
    await Bun.sleep(25);

    expect(connection.restartIceCount).toBe(0);
  });
});

describe("candidate bundling", () => {
  const LONG = { openTimeoutMs: 60_000 };
  const sdpOf = (signal: { payload: unknown }) =>
    (signal.payload as { description: { sdp: string } }).description.sdp;

  test("holds the offer until gathering completes, candidates inside the SDP", async () => {
    const { manager, signals } = makeManager("aaa", LONG);
    manager.connect("bbb");
    const connection = lastConnection();

    await connection.simulateNegotiationNeeded();
    connection.simulateCandidate("candidate:host");
    connection.simulateCandidate("candidate:srflx");
    expect(signals).toHaveLength(0);

    connection.simulateGatheringComplete();

    expect(signals).toHaveLength(1);
    expect(signals[0].target).toBe("bbb");
    expect(sdpOf(signals[0])).toContain("candidate:host");
    expect(sdpOf(signals[0])).toContain("candidate:srflx");
  });

  test("a quiet spell after the last candidate sends the description", async () => {
    const { manager, signals } = makeManager("aaa", {
      ...LONG,
      gatherQuietMs: 5,
      gatherMaxMs: 60_000,
    });
    manager.connect("bbb");
    const connection = lastConnection();

    await connection.simulateNegotiationNeeded();
    await Bun.sleep(15);
    // Quiet only counts once a candidate has arrived.
    expect(signals).toHaveLength(0);

    connection.simulateCandidate("candidate:host");
    await Bun.sleep(15);

    expect(signals).toHaveLength(1);
    expect(sdpOf(signals[0])).toContain("candidate:host");
  });

  test("the hard cap sends the description even with no candidates", async () => {
    const { manager, signals } = makeManager("aaa", {
      ...LONG,
      gatherMaxMs: 5,
    });
    manager.connect("bbb");

    await lastConnection().simulateNegotiationNeeded();
    await Bun.sleep(15);

    expect(signals).toHaveLength(1);
  });

  test("stragglers after the description still trickle individually", async () => {
    const { manager, signals } = makeManager("aaa", LONG);
    manager.connect("bbb");
    const connection = lastConnection();

    await connection.simulateNegotiationNeeded();
    connection.simulateCandidate("candidate:host");
    await Bun.sleep(15);
    expect(signals).toHaveLength(1);

    connection.simulateCandidate("candidate:relay");

    expect(signals).toHaveLength(2);
    expect(signals[1].payload).toEqual({
      candidate: { candidate: "candidate:relay" },
    });
  });

  test("the answer is bundled the same way", async () => {
    const { manager, signals } = makeManager("zzz", LONG);

    await manager.handleSignal("aaa", {
      description: { type: "offer", sdp: "remote" },
    });
    const connection = lastConnection();
    connection.simulateCandidate("candidate:host");
    expect(signals).toHaveLength(0);

    connection.simulateGatheringComplete();

    expect(signals).toHaveLength(1);
    const { description } = signals[0].payload as {
      description: { type: string; sdp: string };
    };
    expect(description.type).toBe("answer");
    expect(description.sdp).toContain("candidate:host");
  });

  test("an accepted remote offer supersedes our held-back offer", async () => {
    // "zzz" is polite towards "aaa": on collision it drops its own offer.
    const { manager, signals } = makeManager("zzz", LONG);
    manager.connect("aaa");
    const connection = lastConnection();

    await connection.simulateNegotiationNeeded();
    await manager.handleSignal("aaa", {
      description: { type: "offer", sdp: "remote" },
    });
    connection.simulateGatheringComplete();

    expect(signals).toHaveLength(1);
    expect(
      (signals[0].payload as { description: { type: string } }).description
        .type
    ).toBe("answer");
  });

  test("an ICE restart gathers again instead of reusing the old generation", async () => {
    const { manager, signals } = makeManager("aaa", LONG);
    manager.connect("bbb");
    const connection = lastConnection();

    await connection.simulateNegotiationNeeded();
    connection.simulateGatheringComplete();
    expect(signals).toHaveLength(1);

    connection.simulateFailure();
    await connection.simulateNegotiationNeeded();
    connection.simulateCandidate("candidate:restarted");
    expect(signals).toHaveLength(1);

    connection.simulateGatheringComplete();

    expect(signals).toHaveLength(2);
    expect(sdpOf(signals[1])).toContain("candidate:restarted");
  });

  test("renegotiating without new candidates sends straight away", async () => {
    const { manager, signals } = makeManager("aaa", LONG);
    manager.connect("bbb");
    const connection = lastConnection();

    await connection.simulateNegotiationNeeded();
    connection.simulateGatheringComplete();
    await connection.simulateNegotiationNeeded();

    expect(signals).toHaveLength(2);
  });

  test("disconnect drops a held-back description", async () => {
    const { manager, signals } = makeManager("aaa", {
      ...LONG,
      gatherMaxMs: 5,
    });
    manager.connect("bbb");

    await lastConnection().simulateNegotiationNeeded();
    manager.disconnect("bbb");
    await Bun.sleep(15);

    expect(signals).toHaveLength(0);
  });
});

describe("broadcast", () => {
  test("reaches every open peer and reports relay need for the rest", () => {
    const { manager } = makeManager("aaa", { unavailable: false });
    manager.connect("bbb");
    const open = lastConnection().channels[0];
    open.simulateOpen();
    manager.connect("ccc");
    lastConnection().simulateFailure();

    const needsRelay = manager.broadcast(MSG);

    expect(needsRelay).toBe(true);
    expect(open.sent.map((raw) => JSON.parse(raw).name)).toEqual(["VOTE"]);
  });

  test("returns false when every peer is reachable", () => {
    const { manager } = makeManager("aaa");
    manager.connect("bbb");
    lastConnection().channels[0].simulateOpen();

    expect(manager.broadcast(MSG)).toBe(false);
  });
});

describe("lifecycle", () => {
  test("disconnect removes the peer without a relay event", () => {
    const { manager, relays } = makeManager("aaa");
    manager.connect("bbb");
    lastConnection().channels[0].simulateOpen();

    manager.disconnect("bbb");

    expect(relays).toHaveLength(0);
    expect(manager.snapshot()).toHaveLength(0);
    expect(manager.isOpen("bbb")).toBe(false);
  });

  test("a torn-down peer's late channel close leaves its replacement alone", () => {
    // Real channels fire `close` asynchronously, so after a leave + rejoin (or
    // StrictMode's destroy + reconnect) it lands once the replacement exists.
    const { manager, relays } = makeManager("aaa", { openTimeoutMs: 60_000 });
    manager.connect("bbb");
    const oldChannel = lastConnection().channels[0];
    manager.send("bbb", MSG);
    const lateClose = oldChannel.onclose;

    manager.disconnect("bbb");
    manager.connect("bbb");
    lateClose?.({});

    expect(relays).toHaveLength(0);
    expect(manager.snapshot()[0].transport).toBe("connecting");
  });

  test("a superseded channel closing does not push the peer to relay", () => {
    const { manager, relays } = makeManager("bbb", { openTimeoutMs: 60_000 });
    manager.connect("aaa");
    const connection = lastConnection();
    const first = connection.simulateRemoteChannel();
    const second = connection.simulateRemoteChannel();
    second.simulateOpen();

    first.close();

    expect(relays).toHaveLength(0);
    expect(manager.snapshot()[0].transport).toBe("p2p");
  });

  test("a superseded channel opening is ignored", () => {
    const { manager } = makeManager("bbb", { openTimeoutMs: 60_000 });
    manager.connect("aaa");
    const connection = lastConnection();
    const first = connection.simulateRemoteChannel();
    connection.simulateRemoteChannel();
    manager.send("aaa", MSG);

    first.simulateOpen();

    // The queued message waits for the channel the peer actually uses.
    expect(first.sent).toHaveLength(0);
    expect(manager.snapshot()[0]).toMatchObject({
      transport: "connecting",
      queuedMessages: 1,
    });
  });

  test("destroy is re-entrant: connecting works again afterwards", () => {
    // Regression: React StrictMode runs the owning effect's cleanup once on
    // mount in dev; a terminal destroy() silently disabled all P2P.
    const { manager } = makeManager("aaa");
    manager.connect("bbb");

    manager.destroy();
    expect(manager.snapshot()).toHaveLength(0);

    manager.connect("bbb");
    expect(manager.snapshot()).toHaveLength(1);
  });

  test("handleSignal from an unknown sender creates the peer entry", async () => {
    const { manager } = makeManager("zzz");

    await manager.handleSignal("aaa", {
      description: { type: "offer", sdp: "fake" },
    });

    expect(manager.snapshot()).toHaveLength(1);
    expect(manager.snapshot()[0].id).toBe("aaa");
  });

  test("snapshot reports the diagnostic shape", () => {
    const { manager } = makeManager("aaa");
    manager.connect("bbb");
    manager.send("bbb", MSG);

    expect(manager.snapshot()[0]).toEqual({
      id: "bbb",
      transport: "connecting",
      channelState: "connecting",
      connectionState: "new",
      polite: false,
      queuedMessages: 1,
      everOpened: false,
    });
  });
});
