// Names the runtime probe shares with its Service programs, kept apart from
// them so the probe can read these without evaluating a program.

/** The nonsecret version strings the programs report. */
export const VERSION_A = "e2e-version-a";
export const VERSION_B = "e2e-version-b";

/** The env name whose value is a made-up canary; only its presence is reported. */
export const CANARY_NAME = "PROBE_CANARY";
