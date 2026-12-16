import { describe, expect, test } from "bun:test";
import type { PeerDiagnostics } from "./PeerManager";
import { TransportStats } from "./transportStats";

const peer = (
  id: string,
  transport: PeerDiagnostics["transport"]
): PeerDiagnostics => ({
  id,
  transport,
  channelState: null,
  connectionState: null,
  polite: false,
  queuedMessages: 0,
  everOpened: false,
});

describe("TransportStats", () => {
  test("summarizes peers by transport and messages by path", () => {
    const stats = new TransportStats();

    stats.recordSent(false);
    stats.recordSent(true);
    stats.recordReceived("p2p");
    stats.recordReceived("p2p");
    stats.recordReceived("relay");

    expect(
      stats.roundSummary([
        peer("a", "p2p"),
        peer("b", "p2p"),
        peer("c", "relay"),
        peer("d", "connecting"),
      ])
    ).toEqual({
      peers_total: 4,
      peers_p2p: 2,
      peers_relay: 1,
      peers_connecting: 1,
      messages_sent: 2,
      messages_sent_relayed: 1,
      messages_received_p2p: 2,
      messages_received_relay: 1,
    });
  });

  test("each summary starts the next round's message counts from zero", () => {
    const stats = new TransportStats();
    stats.recordSent(true);
    stats.recordReceived("relay");
    stats.roundSummary([]);

    expect(stats.roundSummary([peer("a", "p2p")])).toEqual({
      peers_total: 1,
      peers_p2p: 1,
      peers_relay: 0,
      peers_connecting: 0,
      messages_sent: 0,
      messages_sent_relayed: 0,
      messages_received_p2p: 0,
      messages_received_relay: 0,
    });
  });
});
