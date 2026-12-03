import { VERSION_B } from "./names.ts";
import { ProbeHost, serve } from "./program.ts";

export default class ProbeService extends ProbeHost<ProbeService>()(
  "ProbeService",
  { main: import.meta.url },
  serve(VERSION_B),
) {}
