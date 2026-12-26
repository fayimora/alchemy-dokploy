import { describe, expect, it } from "@effect/vitest";
import {
  bucketNameOf,
  folderOf,
  MAX_PREFIX_LENGTH,
  normalizePrefix,
  overlap,
  prefixProblem,
  storageOf,
} from "../src/internal/BackupFolder.ts";

// Names from the retention probe (`backups/retention/s3.list.before-keeper-runs.json`):
// the keeper kept the sibling folder of `<shared>`, `<shared>-sibling`, and
// `alchemy-test-elsewhere/` whole.
const APP = "alchemy-test-backup-pg-retention-kniy1n";
const SHARED = "alchemy-test-backup-shared-179845c2";

describe("normalizePrefix", () => {
  it.each([
    ["", ""],
    ["/", ""],
    [" / ", ""],
    ["daily", "daily/"],
    ["/daily/", "daily/"],
    ["  //daily//  ", "daily/"],
    ["a/b", "a/b/"],
  ])("normalizes %j to %j as Dokploy does", (prefix, normalized) => {
    expect(normalizePrefix(prefix)).toBe(normalized);
  });
});

describe("folderOf", () => {
  it("puts the normalized prefix before the service's app name", () => {
    expect(folderOf(APP, SHARED)).toEqual({ path: `${SHARED}/${APP}/`, unbounded: false });
    expect(folderOf(APP, " /a/b/ ")).toEqual({ path: `a/b/${APP}/`, unbounded: false });
  });

  it("writes straight into the app's folder for the dashboard's default prefix", () => {
    expect(folderOf(APP, "/")).toEqual({ path: `${APP}/`, unbounded: false });
    expect(folderOf(APP, null)).toEqual({ path: `${APP}/`, unbounded: false });
  });

  it.each([
    ["a parent segment", "../elsewhere"],
    ["a parent segment inside", "a/../../b"],
    ["a current segment", "a/./b"],
    ["an empty segment", "a//b"],
  ])("marks a prefix with %s unbounded", (_, prefix) => {
    expect(folderOf(APP, prefix).unbounded).toBe(true);
  });

  it("puts the destination's root before the prefix", () => {
    expect(folderOf(APP, "daily", "orders/")).toEqual({
      path: `orders/daily/${APP}/`,
      unbounded: false,
    });
  });

  it("marks an empty app name unbounded", () => {
    expect(folderOf("", "x").unbounded).toBe(true);
  });
});

describe("overlap", () => {
  const shared = folderOf(APP, SHARED);

  it("finds the same folder", () => {
    expect(overlap(shared, folderOf(APP, `/${SHARED}/`))).toBe("equal");
  });

  it("finds a prefix that runs through another backup's folder, on either side", () => {
    // A prefix that ends in another's prefix and service folder writes
    // inside that folder.
    const nested = folderOf("box", `${SHARED}/${APP}`);
    expect(overlap(shared, nested)).toBe("contains");
    expect(overlap(nested, shared)).toBe("inside");
  });

  it("keeps one database's prefixes apart, the dashboard's default included", () => {
    expect(overlap(shared, folderOf(APP, `${SHARED}/nested`))).toBeUndefined();
    expect(overlap(folderOf(APP, "/"), shared)).toBeUndefined();
  });

  it("keeps a sibling whose name extends the folder's apart, as retention did", () => {
    expect(overlap(shared, folderOf(APP, `${SHARED}-sibling`))).toBeUndefined();
    expect(overlap(folderOf(APP, `${SHARED}-sibling`), shared)).toBeUndefined();
  });

  it("keeps other apps apart", () => {
    expect(overlap(shared, folderOf("alchemy-test-elsewhere", ""))).toBeUndefined();
    expect(overlap(folderOf(`${APP}-2`, ""), folderOf(APP, ""))).toBeUndefined();
  });

  it("puts two volumes of one service, one name extending the other, in the same folder", () => {
    // Volume retention matches `<volume>-*.tar` in its folder, so
    // `app_data-old` falls in the reach of `app_data`. They share a folder.
    expect(overlap(folderOf("app_box", "daily"), folderOf("app_box", "daily"))).toBe("equal");
  });

  it("overlaps an unbounded folder with every folder", () => {
    const escaping = folderOf(APP, "../alchemy-test-elsewhere");
    expect(overlap(escaping, folderOf("unrelated", "x"))).toBe("unbounded");
    expect(overlap(folderOf("unrelated", "x"), escaping)).toBe("unbounded");
  });
});

describe("prefixProblem", () => {
  it.each([
    "production",
    "production/my-app",
    "a/b/c/d",
    "eu-1/orders_v2/pg.16",
    "0",
    `p/${"a".repeat(MAX_PREFIX_LENGTH - 2)}`,
  ])("takes %j, which names one folder", (prefix) => {
    expect(prefixProblem(prefix)).toBeUndefined();
    expect(normalizePrefix(prefix)).toBe(`${prefix}/`);
    expect(folderOf(APP, prefix).unbounded).toBe(false);
  });

  it.each([
    ["an empty string", ""],
    ["a slash", "/"],
    ["a leading slash", "/production"],
    ["a trailing slash", "production/"],
    ["a double slash", "production//my-app"],
    ["a parent segment", "../elsewhere"],
    ["a parent segment inside", "production/../../elsewhere"],
    ["a trailing parent segment", "production/.."],
    ["a current segment", "production/./my-app"],
    ["a lone dot", "."],
    ["surrounding space", " production "],
    ["a space inside", "my app"],
    ["a tab", "production\tapp"],
    ["a newline", "production\napp"],
    ["a NUL", "production\u0000app"],
    ["a backslash", "production\\my-app"],
    ["an upper-case letter, which a case-insensitive store folds", "Production"],
    ["a percent escape", "production%2fmy-app"],
    ["a colon, which rclone reads as a remote", "remote:production"],
    ["a glob", "production/*"],
    ["a bracket glob", "production/[a-z]"],
    ["a brace glob", "production/{a,b}"],
    ["a question mark", "production?"],
    ["a shell substitution", "$(touch x)"],
    ["a backquote", "`id`"],
    ["a semicolon", "a;rm -rf b"],
    ["a quote", "it's"],
    ["a double quote", 'a"b'],
    ["a tilde", "~/backups"],
    ["a leading hyphen, which reads as a flag", "-production"],
    ["a segment starting with a dot", "production/.hidden"],
    ["a non-ASCII letter", "producción"],
    ["a full-width slash", "production\uff0fmy-app"],
    ["a too long prefix", "a".repeat(MAX_PREFIX_LENGTH + 1)],
  ])("refuses %s", (_, prefix) => {
    expect(prefixProblem(prefix)).toMatch(/\.$/);
  });

  it.each([[null], [42], [{}], [["a"]]])("refuses %j, which is not a string", (prefix) => {
    expect(prefixProblem(prefix)).toBe("must be a string.");
  });

  it("takes only the one spelling Dokploy keeps as it is", () => {
    // Dokploy trims slashes and space only when it builds the path, so
    // these all name the folder of `production/my-app`.
    for (const alias of ["/production/my-app", "production/my-app/", " production/my-app"]) {
      expect(normalizePrefix(alias)).toBe("production/my-app/");
      expect(prefixProblem(alias)).toBeDefined();
    }
  });
});

describe("declared prefixes", () => {
  const DB = "pg1-x1y2z3";
  const VOLUME = "cmp1-x1y2z3_box";

  it("finds the same folder for one service and prefix", () => {
    expect(overlap(folderOf(DB, "production"), folderOf(DB, "production"))).toBe("equal");
    expect(overlap(folderOf(VOLUME, "shared"), folderOf(VOLUME, "shared"))).toBe("equal");
  });

  it("keeps siblings whose names extend each other apart", () => {
    expect(overlap(folderOf(DB, "production"), folderOf(DB, "production-old"))).toBeUndefined();
    expect(overlap(folderOf(DB, "a/b"), folderOf(DB, "a/bc"))).toBeUndefined();
  });

  it("finds a folder that differs only in case", () => {
    expect(overlap(folderOf(DB, "production"), folderOf(DB, "Production"))).toBe("equal");
  });

  it("keeps a database and a Compose volume with one prefix apart by their own folders", () => {
    expect(overlap(folderOf(DB, "shared"), folderOf(VOLUME, "shared"))).toBeUndefined();
  });

  it("finds a prefix that names another kind's service folder", () => {
    expect(overlap(folderOf(VOLUME, "/"), folderOf(DB, VOLUME))).toBe("contains");
    expect(overlap(folderOf(VOLUME, "/"), folderOf(DB, `${VOLUME}/x`))).toBe("contains");
    expect(overlap(folderOf(DB, "/"), folderOf(VOLUME, DB))).toBe("contains");
  });

  it("finds a folder a bucket subpath puts inside another", () => {
    // A bucket field that names the folder of a declared prefix writes
    // inside it, whatever the other's kind and prefix.
    const outer = folderOf(DB, "production/my-app");
    expect(overlap(outer, folderOf(VOLUME, "/", outer.path))).toBe("contains");
    expect(overlap(folderOf(VOLUME, "nightly", outer.path), outer)).toBe("inside");
    // `backups/production` holds the folders of the prefix `production`.
    expect(overlap(folderOf(DB, "production"), folderOf(DB, "/", "production/"))).toBe("equal");
    expect(overlap(folderOf(DB, "/"), folderOf(VOLUME, "nightly", `${DB}/`))).toBe("contains");
  });
});

describe("storageOf", () => {
  const destination = { endpoint: "http://minio:9000", bucket: "backups" };

  it("keys the storage by the endpoint and the bucket", () => {
    expect(storageOf(destination)).toEqual(storageOf({ ...destination }));
    expect(storageOf(destination).key).not.toBe(storageOf({ ...destination, bucket: "other" }).key);
    expect(storageOf(destination).key).not.toBe(
      storageOf({ ...destination, endpoint: "http://minio:9001" }).key,
    );
    expect(storageOf(destination).root).toBe("");
  });

  it("splits a path in the bucket field off the bucket's name", () => {
    const nested = storageOf({ ...destination, bucket: "backups/orders/eu" });
    expect(nested).toEqual({ key: storageOf(destination).key, root: "orders/eu/" });
  });

  it("finds a backup whose bucket field names a path inside another's folder", () => {
    // Dokploy writes to `<bucket field>/<prefix>/<app>/`: one backup writes
    // `orders/` straight into `backups`, the other names `backups/orders`.
    const outer = folderOf("orders", "/", storageOf(destination).root);
    const nested = storageOf({ ...destination, bucket: "backups/orders" });
    expect(overlap(outer, folderOf(APP, "daily", nested.root))).toBe("contains");
  });

  it("drops leading slashes from the bucket field, as rclone does", () => {
    expect(storageOf({ ...destination, bucket: "/backups" })).toEqual(storageOf(destination));
    expect(storageOf({ ...destination, bucket: "//backups/orders" })).toEqual({
      key: storageOf(destination).key,
      root: "orders/",
    });
    expect(bucketNameOf("/backups/orders")).toBe("backups");
    expect(bucketNameOf("/")).toBe("");
    expect(bucketNameOf("")).toBe("");
  });

  it("makes a bucket field with an empty path segment unbounded", () => {
    const root = storageOf({ ...destination, bucket: "backups/" }).root;
    expect(folderOf(APP, "daily", root).unbounded).toBe(true);
  });
});
