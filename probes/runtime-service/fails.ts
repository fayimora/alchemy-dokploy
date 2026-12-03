// Fails as it starts, before it serves anything.
import * as Effect from "effect/Effect";
import { ProbeHost } from "./program.ts";

export default class ProbeService extends ProbeHost<ProbeService>()(
  "ProbeService",
  { main: import.meta.url },
  Effect.die(new Error("the probe program fails at startup")),
) {}
