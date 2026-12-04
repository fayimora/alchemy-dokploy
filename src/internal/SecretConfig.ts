// The Configs a declaration resolved to a Redacted string outside any
// Service implementation, where a config read is not captured into the
// Service's env. A database binding accepts such a Config as a password:
// the plan resolves it to the same Redacted value.

const checked = new WeakSet<object>();

/** Record that `config` resolved to a Redacted string outside any Service. */
export const markSecretConfig = (config: object) => {
  checked.add(config);
};

/** Whether `value` is a Config recorded by {@link markSecretConfig}. */
export const isSecretConfig = (value: unknown) =>
  (typeof value === "object" || typeof value === "function") &&
  value !== null &&
  checked.has(value);
