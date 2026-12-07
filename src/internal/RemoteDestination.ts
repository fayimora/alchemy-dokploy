// A credential Dokploy sends from a remote server goes to whatever the
// address it names reaches from that server. Loopback, private and
// link-local addresses and names with no public meaning reach another
// listener there than from the Dokploy server, so such a destination
// cannot be taken to be the one the panel tested.

/** IPv4 ranges that name a machine relative to where they are reached, as [first octet, second octet low, high]. */
const RELATIVE_V4: ReadonlyArray<readonly [number, number, number]> = [
  [0, 0, 255], // this network
  [10, 0, 255], // private
  [100, 64, 127], // shared address space
  [127, 0, 255], // loopback
  [169, 254, 254], // link-local
  [172, 16, 31], // private
  [192, 168, 168], // private
];

const relativeV4 = (address: string) => {
  const octets = address.split(".").map(Number);
  const [first, second] = octets;
  return RELATIVE_V4.some(([a, low, high]) => first === a && second! >= low && second! <= high);
};

const relativeV6 = (address: string) => {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  if (mapped !== null) return relativeV4(mapped[1]!);
  return (
    address === "::" ||
    address === "::1" ||
    /^f[cd][0-9a-f]{0,2}:/.test(address) ||
    /^fe[89ab][0-9a-f]?:/.test(address) ||
    address.startsWith("::ffff:")
  );
};

/** Name spaces that resolve only on the local machine or network. */
const LOCAL_SUFFIXES = [".localhost", ".local", ".internal"];

/**
 * Whether `host`, a name or an IP address with no port, names a machine
 * relative to where it is resolved: loopback, a private, shared, link-local
 * or unspecified address, a single-label name such as `localhost` or
 * `gitea`, or a name under `.localhost`, `.local` or `.internal`.
 */
export const hostRelative = (host: string): boolean => {
  const name = host.toLowerCase().replace(/\.+$/, "");
  if (name.startsWith("[") && name.endsWith("]")) return relativeV6(name.slice(1, -1));
  if (name.includes(":")) return relativeV6(name);
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(name)) return relativeV4(name);
  if (name === "" || !name.includes(".")) return true;
  return LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix));
};

/**
 * The host of a URL Dokploy clones from or logs in to, with no port: of
 * `https://host:port/path`, or of `host:port/path` with no scheme, as a
 * registry URL is written. `undefined` when it has none.
 */
export const hostOf = (url: string): string | undefined => {
  try {
    const hostname = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`)
      .hostname;
    return hostname === "" ? undefined : hostname;
  } catch {
    return undefined;
  }
};
