import { describe, expect, it } from "@effect/vitest";
import {
  backupLayout,
  bucketNameOf,
  folderOf,
  normalizePrefix,
  overlap,
  storageOf,
} from "../src/internal/BackupFolder.ts";

// Names from the retention probe (`backups/retention/s3.list.before-keeper-runs.json`):
// the keeper wrote to `<app>/<shared>/`, and kept the sibling folder
// `<app>/<shared>-sibling/` and `alchemy-test-elsewhere/` whole.
const APP = "alchemy-test-backup-pg-retention-kniy1n";
const SHARED = "alchemy-test-backup-shared-179845c2";

describe("backupLayout", () => {
  it.each(["v0.30.12", "v0.31.0", "v0.31.3", "v0.31.7"])(
    "preserves service-first paths on %s, including older panels with the override",
    (version) => {
      expect(backupLayout(version)).toBe("service-first");
    },
  );

  it.each(["v0.31.8", "v0.31.12"])("places the prefix under the bucket root on %s", (version) => {
    expect(folderOf(APP, " /a/b/ ", "root/", backupLayout(version))).toEqual({
      path: `root/a/b/${APP}/`,
      unbounded: false,
    });
  });
});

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
  it("puts the normalized prefix under the service's app name", () => {
    expect(folderOf(APP, SHARED)).toEqual({ path: `${APP}/${SHARED}/`, unbounded: false });
    expect(folderOf(APP, "a/b")).toEqual({ path: `${APP}/a/b/`, unbounded: false });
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

  it("puts the destination's root before the app name", () => {
    expect(folderOf(APP, "daily", "orders/")).toEqual({
      path: `orders/${APP}/daily/`,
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

  it("finds a nested folder on either side", () => {
    const nested = folderOf(APP, `${SHARED}/nested`);
    expect(overlap(shared, nested)).toBe("contains");
    expect(overlap(nested, shared)).toBe("inside");
  });

  it("finds every backup of the database inside the dashboard's default folder", () => {
    expect(overlap(folderOf(APP, "/"), shared)).toBe("contains");
    expect(overlap(shared, folderOf(APP, "/"))).toBe("inside");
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
    // Dokploy writes to `<bucket field>/<app>/<prefix>/`: one backup writes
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
