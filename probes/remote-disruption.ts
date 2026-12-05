/**
 * The order of the changes the remote probes make to the remote test server
 * and of the steps that put them back: the panel's SSH cut and the remote's
 * Traefik stop. The caller passes the actions; nothing here sends a request.
 */
import {
  type CutEvidence,
  type HostState,
  MIN_CUT_SAMPLES,
  type NodeSample,
  cutRefusal,
} from "./remote-gates.ts";
import { probeError } from "./remote-lib.ts";

/**
 * Runs disruptions and the recoveries that put them back one at a time, in
 * the order asked, so a recovery always waits for a disruption already in
 * flight to settle. Once shutdown starts, no disruption that has not started
 * yet runs, and no operator write is sent; recoveries still run.
 */
export class DisruptionQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private stopping = false;

  /** Whether shutdown started. */
  get shuttingDown(): boolean {
    return this.stopping;
  }

  /** Start shutdown: from now on only recoveries run. */
  shutdown(): void {
    this.stopping = true;
  }

  /** Throw when shutdown started, so nothing new is changed on the remote. */
  assertOpen(what: string): void {
    if (this.stopping) throw probeError(`refusing to ${what}: the run is stopping.`);
  }

  /** Queue a disruption. It is refused when shutdown started before its turn came. */
  disrupt<T>(what: string, work: () => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      this.assertOpen(what);
      return work();
    });
  }

  /** Queue a recovery: it runs once everything queued before it settled. */
  recover<T>(work: () => Promise<T>): Promise<T> {
    return this.enqueue(work);
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work, work);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

/** What stopping and starting the remote's Traefik needs from the caller. */
export interface TraefikActions<T> {
  /** Traefik's state on the remote now. */
  readonly state: (serverId: string) => Promise<HostState>;
  /** The server row of the stop the journal holds, if any. */
  readonly intent: () => string | undefined;
  readonly writeIntent: (serverId: string) => void;
  readonly clearIntent: () => void;
  /** Send the stop. `answered` is false when no answer came, so it may still be carried out. */
  readonly sendStop: (
    serverId: string,
  ) => Promise<{ readonly result: T; readonly answered: boolean }>;
  /** Start Traefik and verify it runs; throws when it does not. */
  readonly start: (serverId: string) => Promise<void>;
}

/**
 * Stop and start the remote's Traefik through the queue. A stop is sent only
 * when Traefik reads running, and is journaled before it is sent. A start
 * clears the journaled stop once Traefik runs again, unless the stop got no
 * answer: it may still be carried out later, so the stop stays journaled
 * and the start throws.
 */
export const traefikControl = <T>(queue: DisruptionQueue, actions: TraefikActions<T>) => {
  let unanswered = false;
  const stop = (serverId: string): Promise<T> =>
    queue.disrupt("stop Traefik", async () => {
      const state = await actions.state(serverId);
      if (state !== "running") {
        throw probeError(
          `Traefik read ${state} before the stop, not running, so it is not stopped.`,
        );
      }
      actions.writeIntent(serverId);
      const sent = await actions.sendStop(serverId);
      if (!sent.answered) unanswered = true;
      return sent.result;
    });
  const start = (): Promise<void> =>
    queue.recover(async () => {
      const serverId = actions.intent();
      if (serverId === undefined) return;
      await actions.start(serverId);
      if (unanswered) {
        throw probeError(
          "Traefik was started, but the stop got no answer and may still be carried out, so it stays in the journal.",
        );
      }
      actions.clearIntent();
    });
  return { stop, start };
};

/** What cutting the panel's SSH needs from the caller. */
export interface CutActions {
  /** A panel read that needs no SSH: whether it answered. */
  readonly control: () => Promise<boolean>;
  /** Cut the panel's SSH and read the firewall's state. */
  readonly block: () => Promise<"open" | "blocked" | "unknown">;
  /** Put SSH back and verify it; answers how long Dokploy took to reach the server again. */
  readonly restore: () => Promise<number | undefined>;
  /** Whether the operator's own SSH to the remote still works. */
  readonly witness: () => Promise<boolean>;
  /** One sample of `cluster.getNodes`. */
  readonly sample: () => Promise<NodeSample>;
  readonly sleep: (ms: number) => Promise<void>;
}

export interface CutOptions<T> {
  readonly sampleEveryMs: number;
  /** How long `cluster.getNodes` may keep answering after the block before the cut fails. */
  readonly firstFailureMs: number;
  /**
   * Establish the cut before the work: take the minimum samples and a
   * control read first, and when that already refuses the window, answer
   * this instead of running the work.
   */
  readonly establishFirst?: (refusal: string) => T;
}

/** What one cut established, and the samples of `cluster.getNodes` taken through it. */
export interface CutWindow<T> {
  readonly result: T;
  readonly evidence: CutEvidence;
  /** Why the window does not count as SSH cut, or undefined when it does. */
  readonly refusal: string | undefined;
  /** With `establishFirst`: why the work was not run, or undefined when it was. */
  readonly refusedBefore: string | undefined;
  readonly cutMs: number | undefined;
  readonly restoredMs: number | undefined;
}

/**
 * Cut the panel's SSH, establish the cut independently of Dokploy's answers
 * (the firewall reads blocked, the operator's SSH still works, a panel read
 * that needs no SSH answers), run `work` while `cluster.getNodes` is
 * sampled every `sampleEveryMs`, and always put SSH back.
 */
export const withSshCut = async <T>(
  actions: CutActions,
  work: () => Promise<T>,
  options: CutOptions<T>,
): Promise<CutWindow<T>> => {
  const controlBefore = await actions.control();
  const samples: Array<NodeSample> = [];
  let result: T;
  let evidence: CutEvidence;
  let refusedBefore: string | undefined;
  let cutMs: number | undefined;
  let restoredMs: number | undefined;
  const topUp = async () => {
    while (samples.length < MIN_CUT_SAMPLES) {
      await actions.sleep(options.sampleEveryMs / 4);
      samples.push(await actions.sample());
    }
  };
  try {
    const firewall = await actions.block();
    const witness = await actions.witness();
    const started = Date.now();
    for (;;) {
      const sample = await actions.sample();
      if (sample !== "ok") {
        samples.push(sample);
        break;
      }
      if (Date.now() - started > options.firstFailureMs) {
        throw probeError(
          "cluster.getNodes still answered long after the panel's SSH rule was removed.",
        );
      }
      await actions.sleep(3_000);
    }
    cutMs = Date.now() - started;
    if (options.establishFirst !== undefined) {
      await topUp();
      refusedBefore = cutRefusal({
        firewall,
        witness,
        controlBefore,
        controlAfter: await actions.control(),
        samples,
      });
    }
    if (refusedBefore !== undefined && options.establishFirst !== undefined) {
      result = options.establishFirst(refusedBefore);
    } else {
      let sampling = true;
      let wake: () => void = () => undefined;
      const woken = new Promise<void>((done) => {
        wake = done;
      });
      const sampler = (async () => {
        while (sampling) {
          await Promise.race([actions.sleep(options.sampleEveryMs), woken]);
          if (sampling) samples.push(await actions.sample());
        }
      })();
      try {
        result = await work();
      } finally {
        sampling = false;
        wake();
        await sampler;
      }
    }
    await topUp();
    evidence = {
      firewall,
      witness,
      controlBefore,
      controlAfter: await actions.control(),
      samples,
    };
  } finally {
    // A failure to restore replaces any error from `work`: it is the one that matters.
    restoredMs = await actions.restore();
  }
  return {
    result,
    evidence,
    refusal: cutRefusal(evidence),
    refusedBefore,
    cutMs,
    restoredMs,
  };
};
