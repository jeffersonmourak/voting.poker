/**
 * Ably rejects (nacks) a publish that lands over a rate limit — most often the
 * 50 msg/s per-channel cap during a join burst in a large room. The rejection
 * is "nonfatal": the connection stays up but that one message is gone. For a
 * relayed vote or round start that is a silently diverged client, and for a
 * handshake signal it is a peer pair that times out into relay, so retry with
 * a jittered backoff instead of dropping it.
 *
 * Limits are counted per second, so the first retry already lands in a fresh
 * window; the jitter keeps a burst's retries from all re-arriving together.
 * A retried message can overtake a later one. That is safe for what we
 * publish: votes are idempotent, CoreClient.backendCallback drops events that
 * do not fit the local state, and PeerManager tolerates stale signals.
 */

const RETRY_BASE_MS = 250;
const MAX_RETRIES = 4;

type RetryOptions = {
  /** First backoff step; doubles on every further attempt. */
  baseDelayMs?: number;
  maxRetries?: number;
  /**
   * Called once when the publish settles, but only if it was rate-limited at
   * least once. `delivered` is false when it was given up on. Telemetry hook.
   */
  onRateLimited?: (info: { rejections: number; delivered: boolean }) => void;
  /** Injectable for tests. */
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Every Ably rate-limit rejection (codes 4291x) carries HTTP status 429. */
export function isRateLimited(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { statusCode?: unknown }).statusCode === 429
  );
}

/**
 * Run `publish`, retrying while it is rejected for rate limiting. Any other
 * failure, or a rate-limit rejection that outlives the retry budget, rejects
 * exactly as the bare publish would have.
 */
export async function publishWithRetry(
  publish: () => Promise<unknown>,
  {
    baseDelayMs = RETRY_BASE_MS,
    maxRetries = MAX_RETRIES,
    random = Math.random,
    sleep = defaultSleep,
    onRateLimited,
  }: RetryOptions = {}
): Promise<void> {
  let rejections = 0;

  for (let attempt = 0; ; attempt += 1) {
    try {
      await publish();

      if (rejections > 0) {
        onRateLimited?.({ rejections, delivered: true });
      }
      return;
    } catch (error) {
      const rateLimited = isRateLimited(error);

      if (rateLimited) {
        rejections += 1;
      }

      if (!rateLimited || attempt >= maxRetries) {
        if (rejections > 0) {
          onRateLimited?.({ rejections, delivered: false });
        }
        throw error;
      }

      // Between 1x and 2x the step: never sooner than the step itself.
      await sleep(baseDelayMs * 2 ** attempt * (1 + random()));
    }
  }
}
