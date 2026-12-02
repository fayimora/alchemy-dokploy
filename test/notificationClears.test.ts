import { describe, expect, it } from "@effect/vitest";
import { clearedEachField } from "../probes/notification-clears.ts";

// The verdict of the probe that clears each optional notification channel
// field, on made-up answers: no request is sent.

const pushover = {
  seeded: { priority: 0, retry: 60, expire: 600 },
  clears: { retry: null, expire: null },
  omitted: [],
};

describe("the notification clear probe's verdict", () => {
  it("confirms a clear that reads back cleared after a seed that read back", () => {
    expect(
      clearedEachField({
        ...pushover,
        seed: { status: 200, channel: { priority: 0, retry: 60, expire: 600 } },
        clear: { status: 200, channel: { priority: 0, retry: null, expire: null } },
      }),
    ).toBe(true);
  });

  it("refuses a 200 that leaves the seeded value in place", () => {
    expect(
      clearedEachField({
        ...pushover,
        seed: { status: 200, channel: { retry: 60, expire: 600 } },
        clear: { status: 200, channel: { retry: 60, expire: null } },
      }),
    ).toBe(false);
  });

  it("refuses a seed that did not read back, so the clear proves nothing", () => {
    expect(
      clearedEachField({
        ...pushover,
        seed: { status: 200, channel: { retry: null, expire: null } },
        clear: { status: 200, channel: { retry: null, expire: null } },
      }),
    ).toBe(false);
  });

  it("refuses a seed equal to the clear value", () => {
    expect(
      clearedEachField({
        seeded: { messageThreadId: "" },
        clears: { messageThreadId: "" },
        omitted: [],
        seed: { status: 200, channel: { messageThreadId: "" } },
        clear: { status: 200, channel: { messageThreadId: "" } },
      }),
    ).toBe(false);
  });

  it("refuses a field left out that the clear did not null", () => {
    const ntfy = { seeded: { accessToken: "made-up" }, clears: {}, omitted: ["accessToken"] };
    const seed = { status: 200, channel: { accessToken: "made-up" } };
    expect(
      clearedEachField({ ...ntfy, seed, clear: { status: 200, channel: { accessToken: null } } }),
    ).toBe(true);
    expect(clearedEachField({ ...ntfy, seed, clear: { status: 200, channel: seed.channel } })).toBe(
      false,
    );
  });

  it("refuses a seed or a clear that did not answer 200", () => {
    const channel = { retry: 60, expire: 600 };
    const cleared = { retry: null, expire: null };
    expect(
      clearedEachField({
        ...pushover,
        seed: { status: 400, channel },
        clear: { status: 200, channel: cleared },
      }),
    ).toBe(false);
    expect(
      clearedEachField({
        ...pushover,
        seed: { status: 200, channel },
        clear: { status: 500, channel: cleared },
      }),
    ).toBe(false);
  });
});
