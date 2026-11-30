import { describe, expect, it } from "@effect/vitest";
import type { PortRow } from "../src/api/port.ts";
import {
  planPorts,
  PortConflict,
  portsComponent,
  type DesiredPort,
  type ManagedPort,
} from "../src/internal/Ports.ts";

const web: DesiredPort = { published: 30080, target: 80, protocol: "tcp", publishMode: "ingress" };

const row = (portId: string, port: DesiredPort): PortRow => ({
  portId,
  publishedPort: port.published,
  targetPort: port.target,
  protocol: port.protocol,
  publishMode: port.publishMode,
});

const managed = (portId: string, port: DesiredPort): ManagedPort => ({ ...port, portId });

describe("planPorts", () => {
  it("is a conflict when an unrecorded live row holds a declared key, even with the same tuple", () => {
    expect(planPorts("a1", [web], [], [row("p9", web)])).toEqual(
      new PortConflict({ applicationId: "a1", portId: "p9", published: 30080, protocol: "tcp" }),
    );
  });

  it("is a conflict when a recorded row is gone and another row holds its key", () => {
    const plan = planPorts("a1", [web], [managed("p1", web)], [row("p9", { ...web, target: 81 })]);
    expect(plan).toBeInstanceOf(PortConflict);
    expect(plan).toMatchObject({ portId: "p9" });
  });

  it("is a conflict when an unrecorded live row holds an unsettled key the props do not list", () => {
    const next = { ...web, published: 30081 };
    const conflict = new PortConflict({
      applicationId: "a1",
      portId: "p9",
      published: 30081,
      protocol: "tcp",
    });
    const live = [row("p1", web), row("p9", next)];
    expect(planPorts("a1", [web], [managed("p1", web)], live, ["30081/tcp"])).toEqual(conflict);
    expect(planPorts("a1", undefined, [managed("p1", web)], live, ["30081/tcp"])).toEqual(conflict);
  });

  it("keeps a recorded live row that matches, with no write", () => {
    expect(planPorts("a1", [web], [managed("p1", web)], [row("p1", web)])).toEqual({
      keep: [managed("p1", web)],
      update: [],
      create: [],
      remove: [],
      siblings: [],
    });
  });

  it("updates a recorded live row that differs", () => {
    const moved = { ...web, target: 8080 };
    expect(planPorts("a1", [moved], [managed("p1", web)], [row("p1", web)])).toMatchObject({
      keep: [],
      update: [managed("p1", moved)],
      create: [],
    });
  });

  it("makes a recorded row that is gone again when its key is free", () => {
    expect(planPorts("a1", [web], [managed("p1", web)], [])).toMatchObject({
      keep: [],
      update: [],
      create: [web],
      remove: [],
    });
  });

  it("removes a recorded row whose key the props drop and creates the new key", () => {
    const next = { ...web, published: 30081 };
    expect(planPorts("a1", [next], [managed("p1", web)], [row("p1", web)])).toMatchObject({
      keep: [],
      update: [],
      create: [next],
      remove: ["p1"],
    });
  });

  it("leaves unrecorded rows on other keys alone and reports them", () => {
    const other = { ...web, published: 30081, protocol: "udp" as const };
    expect(planPorts("a1", [web], [], [row("p9", other)])).toMatchObject({
      create: [web],
      remove: [],
      siblings: ["30081/udp"],
    });
  });

  it("writes nothing when the props leave ports alone", () => {
    expect(planPorts("a1", undefined, [managed("p1", web)], [row("p9", web)])).toEqual({
      keep: [],
      update: [],
      create: [],
      remove: [],
      siblings: ["30080/tcp"],
    });
  });
});

describe("portsComponent", () => {
  it("does not depend on the order of the ports", () => {
    const other = { ...web, published: 30081 };
    expect(portsComponent([other, web])).toEqual(portsComponent([web, other]));
    expect(portsComponent([web])).toEqual(["30080:80/tcp/ingress"]);
  });
});
