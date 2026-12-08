import { describe, expect, test } from "bun:test";
import { isRateLimited, publishWithRetry } from "./publishWithRetry";

const rateLimit = () =>
  Object.assign(new Error("Rate limit exceeded"), {
    statusCode: 429,
    code: 42913,
  });

function harness(failures: unknown[]) {
  const delays: number[] = [];
  let calls = 0;

  const publish = async () => {
    calls += 1;
    if (failures.length) {
      throw failures.shift();
    }
  };

  const options = {
    baseDelayMs: 100,
    random: () => 0.5,
    sleep: async (ms: number) => {
      delays.push(ms);
    },
  };

  return { publish, options, delays, calls: () => calls };
}

describe("isRateLimited", () => {
  test("matches Ably 429 rejections only", () => {
    expect(isRateLimited(rateLimit())).toBe(true);
    expect(isRateLimited({ statusCode: 400, code: 40000 })).toBe(false);
    expect(isRateLimited(new Error("boom"))).toBe(false);
    expect(isRateLimited(null)).toBe(false);
  });
});

describe("publishWithRetry", () => {
  test("a clean publish goes out once with no delay", async () => {
    const { publish, options, delays, calls } = harness([]);

    await publishWithRetry(publish, options);

    expect(calls()).toBe(1);
    expect(delays).toEqual([]);
  });

  test("retries a rate-limited publish with a growing jittered backoff", async () => {
    const { publish, options, delays, calls } = harness([
      rateLimit(),
      rateLimit(),
    ]);

    await publishWithRetry(publish, options);

    expect(calls()).toBe(3);
    // base * 2^attempt * (1 + random)
    expect(delays).toEqual([150, 300]);
  });

  test("gives up after the retry budget and surfaces the rejection", async () => {
    const error = rateLimit();
    const { publish, options, calls } = harness([error, error, error]);

    await expect(
      publishWithRetry(publish, { ...options, maxRetries: 2 })
    ).rejects.toBe(error);
    expect(calls()).toBe(3);
  });

  test("other failures are not retried", async () => {
    const error = new Error("channel failed");
    const { publish, options, delays, calls } = harness([error]);

    await expect(publishWithRetry(publish, options)).rejects.toBe(error);
    expect(calls()).toBe(1);
    expect(delays).toEqual([]);
  });
});
