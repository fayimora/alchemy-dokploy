// Dokploy marks a Git build killed for lack of memory as failed like any
// other, and keeps no reason on its row, so the build log is the only
// place that hints at it. Each builder Dokploy v0.31.4 runs prints a line
// as its step starts and a fixed line when it fails or completes
// (`utils/builders/docker-file.ts:95-105`, `nixpacks.ts:36-41`,
// `heroku.ts:34-39`, `paketo.ts:34-39`, `railpack.ts:101-117`), so the
// lines of the step that failed can be told from earlier steps, the clone
// and later stages such as a registry push. The log quotes build output,
// which can hold env values, so only whether it shows a kill is kept.

/** The line a builder prints when its step fails, then exits. */
const STEP_FAILED = /^❌ (?:Docker|Nixpacks|Heroku|Paketo|Railpack) (?:build|prepare) failed$/;

/** A line a builder prints as a step starts, or as one completes. */
const STEP_BOUNDARY =
  /^(?:Building \S+|Starting (?:nixpacks|heroku|Paketo) build\.\.\.|Preparing Railpack build plan\.\.\.|Building with Railpack frontend\.\.\.|✅ .*)$/;

/**
 * The forms a process killed for lack of memory leaves: BuildKit's
 * `did not complete successfully: exit code: 137`, the `exit status 137`
 * and `signal: killed` of Go tools such as `pack`, the `Killed` a shell
 * prints for a child the kernel killed, and the memory errors of Node, Go
 * and `fork`. Exit 137 is any SIGKILL, so a match is only a hint.
 */
const KILLED: ReadonlyArray<RegExp> = [
  /\bexit code:? 137\b/,
  /\bexit status 137\b/,
  /\bsignal: killed\b/,
  /\b\d+\s+Killed\b/,
  /: Killed$/,
  /\bJavaScript heap out of memory\b/,
  /\bruntime: out of memory\b/,
  /\bCannot allocate memory\b/,
];

/**
 * The lines of the build step that failed, from the last line that started
 * or completed a step before the builder's failure line up to it; none when
 * the log shows no builder's failure, as when the clone or a registry push
 * failed instead.
 */
const failedStep = (log: string): ReadonlyArray<string> => {
  const lines = log.split("\n").map((line) => line.replace(/\r$/, "").trim());
  const failed = lines.findLastIndex((line) => STEP_FAILED.test(line));
  if (failed === -1) return [];
  const start = lines.slice(0, failed).findLastIndex((line) => STEP_BOUNDARY.test(line));
  return lines.slice(start + 1, failed);
};

/** Whether a failed build's log shows a kill that is often for lack of memory, in the build step that failed. */
export const killedForMemory = (log: string) =>
  failedStep(log).some((line) => KILLED.some((form) => form.test(line)));
