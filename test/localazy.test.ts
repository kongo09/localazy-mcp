import { describe, expect, it } from "vitest";
import { redact } from "../src/config.js";
import { LocalazyClient, LocalazyError, parseLossless, RateLimiter, type Clock, type FetchLike } from "../src/localazy.js";

/** A clock that only moves when something sleeps. */
function fakeClock(): Clock & { t: number } {
  const c = {
    t: 1_000_000,
    now: () => c.t,
    sleep: async (ms: number) => {
      c.t += ms;
    },
  };
  return c;
}

const TOKEN = "secret-token-0123456789abcdef";

function clientWith(responses: { status: number; body: string }[], clock = fakeClock()) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)]!;
    return { status: r.status, text: async () => r.body };
  };
  const client = new LocalazyClient({
    limiter: new RateLimiter(4, 60, clock),
    fetch: fetchImpl,
    clock,
    knownTokens: () => [TOKEN],
  });
  return { client, calls, clock };
}

describe("parseLossless", () => {
  it("keeps 64-bit version ids exact", () => {
    const parsed = parseLossless('{"keys":[{"id":"_a1","vid":-6281669567618189974,"value":"x"},{"id":"_a2","vid": 6281669567618189975}]}') as {
      keys: { vid: string }[];
    };
    expect(parsed.keys[0]!.vid).toBe("-6281669567618189974");
    expect(parsed.keys[1]!.vid).toBe("6281669567618189975");
    // The naive way loses the last digits.
    expect(String(JSON.parse('{"vid":-6281669567618189974}').vid)).not.toBe("-6281669567618189974");
  });
});

describe("RateLimiter", () => {
  it("never allows more than 60 requests in any minute or 4 in any second", async () => {
    const clock = fakeClock();
    const limiter = new RateLimiter(4, 60, clock);
    const stamps: number[] = [];
    // Two "projects" sharing the limiter.
    await Promise.all(
      Array.from({ length: 150 }, async () => {
        await limiter.acquire();
        stamps.push(clock.now());
      }),
    );
    stamps.sort((a, b) => a - b);
    for (let i = 0; i < stamps.length; i++) {
      const inMinute = stamps.filter((t) => t >= stamps[i]! && t < stamps[i]! + 60_000).length;
      const inSecond = stamps.filter((t) => t >= stamps[i]! && t < stamps[i]! + 1_000).length;
      expect(inMinute).toBeLessThanOrEqual(60);
      expect(inSecond).toBeLessThanOrEqual(4);
    }
    expect(stamps.length).toBe(150);
  });
});

describe("LocalazyClient", () => {
  it("follows next until it is absent", async () => {
    const { client, calls } = clientWith([
      { status: 200, body: '{"keys":[{"id":"a","key":["a"],"value":"A","vid":1}],"next":"p2"}' },
      { status: 200, body: '{"keys":[{"id":"b","key":["b"],"value":"B","vid":2}],"next":"p3"}' },
      { status: 200, body: '{"keys":[{"id":"c","key":["c"],"value":"C","vid":3}]}' },
    ]);
    const r = await client.listKeys(TOKEN, "proj", "file", "de", { extraInfo: true });
    expect(r.keys.map((k) => k.id)).toEqual(["a", "b", "c"]);
    expect(r.pages).toBe(3);
    expect(calls[0]!.url).toContain("extra_info=true");
    expect(calls[0]!.url).not.toContain("next=");
    expect(calls[1]!.url).toContain("next=p2");
    expect(calls[2]!.url).toContain("next=p3");
  });

  it("only ever sends GET requests", async () => {
    const methods: string[] = [];
    const client = new LocalazyClient({
      limiter: new RateLimiter(4, 60, fakeClock()),
      fetch: async (_url, init) => {
        methods.push(init.method);
        return { status: 200, text: async () => "{}" };
      },
    });
    await client.listFiles(TOKEN, "p");
    await client.listKeys(TOKEN, "p", "f", "de");
    await client.getGlossary(TOKEN, "p");
    expect(new Set(methods)).toEqual(new Set(["GET"]));
  });

  it("retries on 429 and then succeeds", async () => {
    const { client, calls } = clientWith([
      { status: 429, body: "slow down" },
      { status: 200, body: "[]" },
    ]);
    await expect(client.listFiles(TOKEN, "p")).resolves.toEqual([]);
    expect(calls.length).toBe(2);
  });

  it("reports a 401 with Localazy's message and no token", async () => {
    const { client } = clientWith([
      { status: 401, body: `{"success":false,"code":401,"message":"You are not allowed, ${TOKEN}","error":"unauthorized"}` },
    ]);
    const err = (await client.listFiles(TOKEN, "p").catch((e) => e)) as LocalazyError;
    expect(err).toBeInstanceOf(LocalazyError);
    expect(err.status).toBe(401);
    expect(err.code).toBe("unauthorized");
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).toContain("<token>");
  });

  it("does not leak the token from a network error", async () => {
    const clock = fakeClock();
    const client = new LocalazyClient({
      limiter: new RateLimiter(4, 60, clock),
      clock,
      knownTokens: () => [TOKEN],
      fetch: async () => {
        throw new Error(`connect failed for Bearer ${TOKEN}`);
      },
    });
    const err = (await client.listFiles(TOKEN, "p").catch((e) => e)) as Error;
    expect(err.message).not.toContain(TOKEN);
  });

  it("percent-encodes language codes with #", async () => {
    const { client, calls } = clientWith([{ status: 200, body: '{"keys":[]}' }]);
    await client.listKeys(TOKEN, "p", "f", "zh#Hans");
    expect(calls[0]!.url).toContain("/keys/zh%23Hans?");
  });
});

describe("redact", () => {
  it("replaces every known token", () => {
    expect(redact(`a ${TOKEN} b ${TOKEN}`, [TOKEN])).toBe("a <token> b <token>");
  });
});
