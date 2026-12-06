// A build that runs out of memory is killed by the kernel, and the tools
// Dokploy builds with report it in the build log in a few fixed forms.
// Dokploy marks such a deployment as failed like any other, and keeps no
// reason on its row, so the log is the only place that tells the two
// apart. The log quotes build output, which can hold env values, so only
// whether it shows one of these forms is kept.

/**
 * The forms a build killed for lack of memory leaves in its log:
 * BuildKit's `did not complete successfully: exit code: 137`, the
 * `exit status 137` and `signal: killed` of Go tools such as `pack`,
 * the `Killed` a shell prints for a child the kernel killed, and the
 * "out of memory" and "Cannot allocate memory" of the kernel, Go and
 * Node.
 */
const OUT_OF_MEMORY: ReadonlyArray<RegExp> = [
  /\bexit code:? 137\b/,
  /\bexit status 137\b/,
  /\bsignal: killed\b/,
  /\b\d+\s+Killed\b/,
  /: Killed$/m,
  /\bout of memory\b/i,
  /\bCannot allocate memory\b/,
];

/** Whether a failed build's log shows that the build was killed for lack of memory. */
export const killedForMemory = (log: string) => OUT_OF_MEMORY.some((form) => form.test(log));
