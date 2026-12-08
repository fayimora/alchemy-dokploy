import { describe, expect, it } from "@effect/vitest";
import { Redacted } from "effect";
import type { ServedRow } from "../src/internal/CertificateChain.ts";
import { leftoverCertificates } from "./live/certificateLeftovers.ts";

// What the live certificate test removes when it finishes.

const HOST = "alchemy-test-run1.invalid";

const row = (certificateId: string, name: string, names: ReadonlyArray<string>): ServedRow => ({
  certificateId,
  name,
  certificatePath: `certificate-${certificateId}`,
  serverId: null,
  certificateDataSha256: "0".repeat(64),
  chainDigest: Redacted.make("0".repeat(64)),
  leaf: {
    names,
    validFrom: "2026-01-01T00:00:00.000Z",
    notAfter: "2026-01-02T00:00:00.000Z",
    fingerprint: "1".repeat(64),
  },
});

describe("leftoverCertificates", () => {
  it("selects this run's recorded certificates and its host's, and keeps another run's", () => {
    const recorded = row("c1", "alchemy-owner/v1/created/run1/Tls/c1", ["alchemy-test-x.invalid"]);
    const unrecorded = row("c2", "alchemy-create-attempt/v1/0", [HOST]);
    const otherRun = row("c3", "alchemy-owner/v1/created/run2/Tls/c3", [
      "alchemy-test-run2.invalid",
    ]);
    const renamed = row("c4", "alchemy-test-renamed", ["alchemy-test-x.invalid"]);
    const markers = new Map([
      ["c1", recorded.name],
      ["c4", "alchemy-owner/v1/created/run1/Tls/c4"],
    ]);
    expect(
      leftoverCertificates([recorded, unrecorded, otherRun, renamed], HOST, markers).map(
        (selected) => selected.certificateId,
      ),
    ).toEqual(["c1", "c2"]);
  });
});
