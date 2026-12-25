# Ownership and adoption

Before the provider changes or deletes a row in Dokploy, it must know that the row belongs to the stack. This page explains how the provider knows, and why adoption works the way it does.

## Why a name is not enough

Most infrastructure providers find a resource by its name. In Dokploy that is unsafe.

- Project names are not unique. Dokploy allows several environments with one name in a project, and several domains on one route.
- A dashboard user can rename or copy a row at any time.
- State can be lost, and a run can crash between a create and the state write.

A provider that trusted a name would eventually delete a project that someone else made. The provider therefore never treats a name that you chose as proof of ownership.

## The ownership marker

Where Dokploy gives a row a field that the provider can use, the provider writes an ownership marker into that field. The marker names the stack, the stage, the logical id, and the row's own id.

| Resource | Where the marker is |
|---|---|
| Project | A tag named `alchemy-owner/v1/...` that the provider attaches to the project. |
| Application, Service, and databases | The Swarm label `run.alchemy.owner`. |
| Compose | The row's `description`. |
| Schedule and server | The row's `description`, before Dokploy v0.32.0. |
| Backup | The row's `customName`. |
| Certificate, notification, AI provider, and DNS provider | The row's `name`. The dashboard shows the marker as the name. |
| Telemetry provider | `extraConfig["alchemy.owner"]`. |

The row's own id is part of the marker for a reason. A copy that someone makes with `project.duplicate` gets a new id, so the copied marker does not read as owned.

The provider reads the marker again right before each write and before destroy. If the marker is no longer the value that state recorded, the operation fails with an `...OwnershipChanged` error and changes nothing.

## Rows that have no place for a marker

Environments, domains, networks, vault providers, and organizations have no field that can hold a marker. For these, the id in state is the only proof of ownership. The same holds for schedules and servers on Dokploy v0.32.0, which removed their `description`.

Such an id does not tell a panel apart from a copy of it. If you restore Dokploy's database from a backup of the same instance, a row can have the recorded id and other content than state records. The restored panel has the same instance id, so the target check passes too. Read the plan before you deploy to a restored panel.

Two things follow from that:

- The provider never claims such a row by its name or its props. A domain with the same host and path as a declared domain is a conflict, not a match.
- `alchemy unsafe nuke` never lists these rows, because nothing shows which stack made them.

## The target

A marker reads the same on whichever instance the credentials reach. A marker alone therefore does not say which instance a resource lives on.

Each resource therefore records its target in state: the origin of `DOKPLOY_URL`, the organization, and the id of the instance. When the credentials reach another target, every operation fails with `TargetMismatch` before it reads the resource. A row that is missing on the wrong instance must never read as deleted.

## Created and adopted

A marker also records how the stack came to own the row, as `created` or `adopted`. The difference decides what the stack may destroy.

- Destroy deletes a row that the stack created.
- Destroy never deletes an adopted row. It removes the marker and drops the state.
- Nuke lists only created rows.

The reasoning is that adoption gives a stack the right to manage a resource, not the right to end it. Someone made that project before the stack existed, and other things may depend on it.

## Why adoption takes two deploys

The first deploy of an adopted resource only records the claim. It attaches the marker where there is one, and applies no props. Until that deploy succeeds, the resource is a candidate, with `claimed: false`.

This split keeps a mistaken adoption cheap. If the id is wrong, or the plan refuses the adoption, nothing in the resource has changed, and destroy has nothing to undo. Only a second deploy, with the claim on record, writes the declared props.

The provider also claims a candidate only while the declaration still names it. If you remove the id, the deploy fails with an `...AdoptionWithdrawn` error. The provider cannot see the adoption policy at that point, so it checks the id alone.

## One owner per row

A row never has two owners.

- Adoption of a row that carries another stack's marker fails with an `...OwnedElsewhere` error.
- Adoption of a row that another resource of the same stack records fails with a `...ManagedElsewhere` error.

Two stacks that both wrote the same row would each undo the other's changes on every deploy.

## Why some resources are never replaced

When a created row disappears, the next deploy makes a new one, and Alchemy replans whatever used the old id.

A resource that was adopted, or that is declared by id, is never replaced. The declaration names one specific row. A new row with another id would not be the row that you asked the stack to manage. The plan fails with a `...ReplacementRefused` error, and the change is yours to make.

## What this costs

The design has costs that you see in daily use:

- A notification or an AI provider shows a marker where you would expect a name.
- Many resources cannot be adopted at all.
- After lost state, only the rows that carry a marker can be taken back. See [Recover after lost state](../guides/recover-after-lost-state.md).

The alternative is a provider that guesses. On a shared instance, a wrong guess deletes someone's production data.
