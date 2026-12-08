# Deploys and lost answers

A request to Dokploy can succeed while its answer never arrives. Much of the provider's behavior follows from how it handles that case. This page explains the rules, and what they mean when a deploy fails.

## One write, sent once

Dokploy's API has no idempotency key. If the provider sent a create twice, Dokploy would make two rows.

The provider therefore sends each write once and never retries it. When an answer is lost, the provider does not guess. The next read decides what happened.

## How a create survives a lost answer

Many creates answer with nothing that identifies the new row, and names are not unique. The provider needs another way to find a row whose create it cannot confirm.

For most resources, a create runs like this:

1. The provider records a random token in state.
2. It sends the create with the token in a field of the row, such as the name. The row is inert at this point. A notification has every event off, an AI provider is disabled, and a vault provider has no assignment.
3. It finds the row by the token, and sends a full write that puts the [ownership marker](ownership-and-adoption.md#the-ownership-marker) in place of the token.
4. It reads the row back.

If the answer to step 2 is lost, the next deploy looks for the same token before it creates anything. It finds the row and continues. The provider never looks for the row by a name, because a name does not prove which request made the row.

The token leads to three errors:

- `...OwnershipAmbiguous`. Two rows hold the token.
- `...CreateUnconfirmed`. No row holds the token. The next deploy looks for the same token before it creates again.
- `...RepairNeedsDeploy`. Drift repair found the row gone. Repair cannot record a token in state first, so it creates nothing. A deploy makes the row.

### Late duplicates

A lost create can still land after a retry made its own row. State keeps the token after the marker replaces it, so the next deploy recognizes the extra row and deletes it. The extra row was created inert, so it did nothing in the meantime.

## Why every write is followed by a read

A successful answer does not prove that the row holds what the provider sent. The provider therefore reads the row after each write, and compares it with what it sent. A field that the row does not hold fails with a `...WriteNotApplied` error.

Deletes get the same treatment. A row that still answers after its delete fails with a `...DeleteUnconfirmed` error.

## When "not found" does not mean gone

The provider replaces a row that was deleted outside the stack. A wrong "gone" would therefore create a duplicate, so the provider is strict about what counts as absent.

- Dokploy answers some requests with the same 404 for "not found" and "not permitted". That answer is `NotFoundOrNotPermitted`, and the provider never reads it as absent.
- A 404 that does not carry Dokploy's own JSON refusal did not come from Dokploy. A proxy can produce one. The provider never reads it as absent either.
- Before the provider plans a replacement, a listing that cannot answer 404 must agree that the row is gone. Otherwise the plan fails with `AbsenceNotConfirmed`.

## Deploys of workloads

A rollout is a longer version of the same problem. The provider sends one deploy and then follows it to a verdict. It reads the deployment rows and the running Swarm service.

If someone else sends a deploy during the rollout, the provider cannot tell which deploy produced what runs. The rollout fails with `DeploymentAmbiguous`. [Rollout failures](../reference/resources/application.md#rollout-failures) lists the other verdicts.

## Destroys that stop part way

A destroy that fails leaves the resource in state. The next deploy that declares the resource resumes it with the same id, and does not create a second one. [Unfinished destroys](../reference/resources/README.md#unfinished-destroys) describes the rules.

## What this means for you

For most failures, run the deploy again. The provider reads what is there and continues from it. Each error message says what to do when a second run is not enough.

A few creates cannot use a token, and need you to look:

- **`ApiKeyCreateLost`.** Dokploy shows a key's secret once. If that answer is lost, nobody has the secret. See [A lost create](../reference/resources/api-key.md#a-lost-create).
- **`MemberCreateUnconfirmed`.** An account can be found only by its email, and anyone may have made it. See [A lost create answer](../reference/resources/member.md#a-lost-create-answer).
- **`InvitationCreateUnconfirmed`.** The same applies to an invitation. See [A lost invite answer](../reference/resources/organization-invitation.md#a-lost-invite-answer).

One gap is known. A database write whose answer was lost may still be applied after the run gave up on it. See [Limitations](../reference/limitations.md#databases).

## The alternative

A provider that retried writes would recover from more failures without help. It would also, now and then, create a second database or send a second invitation. This provider prefers a deploy that stops with a clear error over one that leaves a duplicate behind.
