import type { PeerDiagnostics } from "./PeerManager";

export type RoundTransportSummary = {
  /** Peers this client currently tracks, by how their events travel. */
  peers_total: number;
  peers_p2p: number;
  peers_relay: number;
  peers_connecting: number;
  /** Pool events this client sent since the previous summary. */
  messages_sent: number;
  /** …of which at least one peer could only be reached through Ably. */
  messages_sent_relayed: number;
  /** Pool events this client received since the previous summary. */
  messages_received_p2p: number;
  messages_received_relay: number;
};

/**
 * Counts the pool events (start/end/vote/moderator sync) one client moves over
 * each transport, so a per-round summary can say how much of the room's real
 * traffic rode peer data channels versus the Ably relay. The connection events
 * (`p2p_channel_opened`, `p2p_relay_fallback`) only describe attempts; this is
 * the usage measure. Signaling and presence are not counted.
 */
export class TransportStats {
  #sent = 0;
  #sentRelayed = 0;
  #receivedP2p = 0;
  #receivedRelay = 0;

  /** An outgoing pool event; `relayed` when it also had to be published to Ably. */
  recordSent(relayed: boolean) {
    this.#sent += 1;

    if (relayed) {
      this.#sentRelayed += 1;
    }
  }

  recordReceived(transport: "p2p" | "relay") {
    if (transport === "p2p") {
      this.#receivedP2p += 1;
    } else {
      this.#receivedRelay += 1;
    }
  }

  /** Summarize the round that just ended and start counting the next one. */
  roundSummary(peers: PeerDiagnostics[]): RoundTransportSummary {
    const count = (transport: PeerDiagnostics["transport"]) =>
      peers.filter((peer) => peer.transport === transport).length;

    const summary: RoundTransportSummary = {
      peers_total: peers.length,
      peers_p2p: count("p2p"),
      peers_relay: count("relay"),
      peers_connecting: count("connecting"),
      messages_sent: this.#sent,
      messages_sent_relayed: this.#sentRelayed,
      messages_received_p2p: this.#receivedP2p,
      messages_received_relay: this.#receivedRelay,
    };

    this.#sent = 0;
    this.#sentRelayed = 0;
    this.#receivedP2p = 0;
    this.#receivedRelay = 0;

    return summary;
  }
}
