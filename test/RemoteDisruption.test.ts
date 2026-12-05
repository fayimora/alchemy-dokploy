import { describe, expect, it } from "@effect/vitest";
import {
  type CutActions,
  DisruptionQueue,
  type TraefikActions,
  traefikControl,
  withSshCut,
} from "../probes/remote-disruption.ts";
import { MIN_CUT_SAMPLES, type HostState, type NodeSample } from "../probes/remote-gates.ts";

const tick = () => new Promise<void>((done) => setImmediate(done));

/** A promise and the function that settles it. */
const gate = <T>() => {
  let release: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    release = done;
  });
  return { promise, release };
};

describe("the disruption queue", () => {
  it("runs a recovery only once the disruption in flight settled", async () => {
    const queue = new DisruptionQueue();
    const inFlight = gate<void>();
    const order: Array<string> = [];
    const stop = queue.disrupt("stop", async () => {
      order.push("stop sent");
      await inFlight.promise;
      order.push("stop settled");
    });
    await tick();
    queue.shutdown();
    const recovered = queue.recover(async () => {
      order.push("recovered");
    });
    await tick();
    expect(order).toEqual(["stop sent"]);
    inFlight.release();
    await Promise.all([stop, recovered]);
    expect(order).toEqual(["stop sent", "stop settled", "recovered"]);
  });

  it("refuses a disruption whose turn comes after shutdown started, and every operator write", async () => {
    const queue = new DisruptionQueue();
    const inFlight = gate<void>();
    const first = queue.disrupt("first", () => inFlight.promise);
    let ran = false;
    const queued = queue.disrupt("cut the panel's SSH", async () => {
      ran = true;
    });
    await tick();
    queue.shutdown();
    inFlight.release();
    await first;
    await expect(queued).rejects.toThrow(/refusing to cut the panel's SSH: the run is stopping/);
    expect(ran).toBe(false);
    expect(() => queue.assertOpen("change the server")).toThrow(/stopping/);
    await expect(queue.recover(async () => "back")).resolves.toBe("back");
  });
});

describe("stopping and starting Traefik", () => {
  const fake = (options: { state?: HostState; answered?: boolean; send?: Promise<void> } = {}) => {
    const log: Array<string> = [];
    let intent: string | undefined;
    const actions: TraefikActions<string> = {
      state: async () => {
        log.push("state");
        return options.state ?? "running";
      },
      intent: () => intent,
      writeIntent: (serverId) => {
        log.push("intent");
        intent = serverId;
      },
      clearIntent: () => {
        log.push("clear");
        intent = undefined;
      },
      sendStop: async () => {
        log.push("send");
        await options.send;
        log.push("sent");
        return { result: "stopped", answered: options.answered ?? true };
      },
      start: async () => {
        log.push("start");
      },
    };
    return { log, actions, intent: () => intent };
  };

  it("journals the stop only after Traefik read running, and clears it once started", async () => {
    const queue = new DisruptionQueue();
    const { log, actions, intent } = fake();
    const control = traefikControl(queue, actions);
    await expect(control.stop("srv-1")).resolves.toBe("stopped");
    expect(intent()).toBe("srv-1");
    await control.start();
    expect(log).toEqual(["state", "intent", "send", "sent", "start", "clear"]);
    expect(intent()).toBeUndefined();
  });

  it("does not stop a Traefik that does not read running, nor after shutdown started", async () => {
    for (const state of ["stopped", "missing", "unknown"] as const) {
      const { log, actions } = fake({ state });
      await expect(traefikControl(new DisruptionQueue(), actions).stop("srv-1")).rejects.toThrow(
        /not running/,
      );
      expect(log).toEqual(["state"]);
    }
    const queue = new DisruptionQueue();
    queue.shutdown();
    const { log, actions } = fake();
    await expect(traefikControl(queue, actions).stop("srv-1")).rejects.toThrow(/stopping/);
    expect(log).toEqual([]);
  });

  it("starts only once a stop in flight settled when shutdown comes during it", async () => {
    const queue = new DisruptionQueue();
    const send = gate<void>();
    const { log, actions, intent } = fake({ send: send.promise });
    const control = traefikControl(queue, actions);
    const stopped = control.stop("srv-1");
    await tick();
    queue.shutdown();
    const started = control.start();
    await tick();
    expect(log).toEqual(["state", "intent", "send"]);
    send.release();
    await Promise.all([stopped, started]);
    expect(log).toEqual(["state", "intent", "send", "sent", "start", "clear"]);
    expect(intent()).toBeUndefined();
  });

  it("keeps the stop journaled when it got no answer, since it may still be carried out", async () => {
    const queue = new DisruptionQueue();
    const { log, actions, intent } = fake({ answered: false });
    const control = traefikControl(queue, actions);
    await control.stop("srv-1");
    await expect(control.start()).rejects.toThrow(/stays in the journal/);
    expect(log).toContain("start");
    expect(log).not.toContain("clear");
    expect(intent()).toBe("srv-1");
  });
});

describe("the SSH cut window", () => {
  const fake = (options: {
    samples?: ReadonlyArray<NodeSample>;
    firewall?: "open" | "blocked" | "unknown";
    witness?: boolean;
  }) => {
    const log: Array<string> = [];
    const samples = [...(options.samples ?? [])];
    const actions: CutActions = {
      control: async () => true,
      block: async () => {
        log.push("block");
        return options.firewall ?? "blocked";
      },
      restore: async () => {
        log.push("restore");
        return 1_000;
      },
      witness: async () => options.witness ?? true,
      sample: async () => samples.shift() ?? "ssh",
      sleep: () => tick(),
    };
    return { log, actions };
  };
  const options = { sampleEveryMs: 20_000, firstFailureMs: 120_000 } as const;
  const refused = (): ReadonlyArray<string> => [];

  it("with the cut established first, sends nothing when the samples before the work refuse it", async () => {
    const { log, actions } = fake({ samples: ["ssh", "ssh", "ok"] });
    let ran = false;
    const window = await withSshCut(
      actions,
      async (): Promise<ReadonlyArray<string>> => {
        ran = true;
        return ["application.delete"];
      },
      { ...options, establishFirst: refused },
    );
    expect(ran).toBe(false);
    expect(window.result).toEqual([]);
    expect(window.refusedBefore).toMatch(/did not fail with an SSH error/);
    expect(window.refusal).toBeDefined();
    expect(log).toEqual(["block", "restore"]);
  });

  it("with the cut established first, refuses a firewall that does not read blocked or a lost witness", async () => {
    for (const setup of [{ firewall: "unknown" as const }, { witness: false }]) {
      const { actions } = fake(setup);
      let ran = false;
      const window = await withSshCut(
        actions,
        async () => {
          ran = true;
          return ["sent"];
        },
        { ...options, establishFirst: refused },
      );
      expect(ran).toBe(false);
      expect(window.refusedBefore).toBeDefined();
    }
  });

  it("runs the work once the cut is established and sampled, and samples it throughout", async () => {
    const { log, actions } = fake({});
    const window = await withSshCut(actions, async () => ["sent"], {
      ...options,
      establishFirst: refused,
    });
    expect(window.result).toEqual(["sent"]);
    expect(window.refusedBefore).toBeUndefined();
    expect(window.refusal).toBeUndefined();
    expect(window.evidence.samples.length).toBeGreaterThanOrEqual(MIN_CUT_SAMPLES);
    expect(log).toEqual(["block", "restore"]);
  });

  it("without it, runs the work and judges the window afterwards, and always restores", async () => {
    const { log, actions } = fake({ samples: ["ssh", "ok"] });
    const window = await withSshCut(actions, async () => "read", options);
    expect(window.result).toBe("read");
    expect(window.refusal).toMatch(/did not fail with an SSH error/);
    const failing = fake({});
    await expect(
      withSshCut(
        failing.actions,
        async () => {
          throw new Error("work failed");
        },
        options,
      ),
    ).rejects.toThrow("work failed");
    expect(failing.log).toEqual(["block", "restore"]);
    expect(log).toEqual(["block", "restore"]);
  });
});
