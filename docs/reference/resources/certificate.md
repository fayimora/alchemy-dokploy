# `Dokploy.Certificate`

An existing TLS certificate and its private key. Dokploy writes the pair to Traefik's dynamic directory on the Dokploy server or on a remote server registered with [`Dokploy.Server`](server.md).

```ts
const certificate = yield* Dokploy.Certificate("Wildcard", {
  certificateData: Redacted.make(chainPem), // the leaf first, then any intermediates
  privateKey: Redacted.make(keyPem),
});
yield* Dokploy.Domain("Web", {
  applicationId: app.applicationId,
  host: "app.example.com",
  port: 80,
  https: true,
  certificateRevision: certificate.revision,
});
```

## Props

| Prop | Value |
|---|---|
| `certificateData` | The `Redacted` PEM chain, leaf first, then any intermediates. |
| `privateKey` | The `Redacted` private key for the leaf. |
| `serverId` | The remote server that serves the certificate. If omitted, the Dokploy server serves it. |

The provider never generates a certificate. Pass a pair from your certificate authority.

Before any request, the provider checks the pair. An invalid prop fails with `CertificateInvalidProps`. The error names the field and a reason, never a value.

| Reason | Condition |
|---|---|
| `parse` | The chain or key does not parse. |
| `not-certificate` | The chain contains something other than PEM certificate blocks and whitespace around or between them. |
| `expired` | The leaf has expired. |
| `no-names` | The leaf names no DNS host. |
| `key-mismatch` | The key does not belong to the leaf. |
| `server-id` | The server id is empty. |

The `not-certificate` check refuses a private key, any other PEM block, or text such as a `subject=` header. Dokploy would write that material to the chain file as sent. Remove anything outside the certificate blocks before passing the chain.

## Attributes

| Attribute | Value |
|---|---|
| `certificateId` | The certificate's id. |
| `certificatePath` | The folder under Traefik's `dynamic/certificates/`. |
| `names` | The leaf's DNS names, in lowercase. |
| `notAfter` | The end of the leaf's validity. |
| `fingerprint` | The SHA-256 of the leaf. |
| `chainSha256` | The SHA-256 of the chain. |
| `revision` | The value to pass as `certificateRevision`. |
| `target` | The Dokploy instance. |
| `serverId` | The remote server id, when set. |
| `nodeId` | The recorded Swarm node id, when the certificate is on a remote server. |
| `filesUnverified` | Present while a remote write has not been verified. |
| `markerValue` | The ownership marker. |
| `attempt` | The create's token. State keeps it after the marker replaces the token in the row. |

- Attributes record the chain only as its SHA-256.
- The private key never reaches attributes, an error, a log, or a span. The provider never decodes it from a read.
- The `certificateData` and `privateKey` props sit in state as given. Use a state store approved for secrets.

## Ownership

A row whose `name` no longer holds this resource's marker fails every write and destroy with `CertificateOwnershipChanged`. The provider does not change the row.

If Dokploy holds the row on another server than the one state records, every write and destroy fails with `CertificateNotOnServer`.

After the coverage and target checks for a write or delete, the provider reads the row again. The request goes out only if the row still has the name, folder, server, and chain that the checks read. On a remote server, the provider then reads the node again just before sending the request.

| Change | Error |
|---|---|
| The name changed. | `CertificateOwnershipChanged` |
| The server changed. | `CertificateNotOnServer` |
| The folder or chain changed, or the row is gone. | `CertificateChangedDuringCheck` |

The provider sends no request to change the row in these cases.

## Adoption

You cannot adopt an existing certificate. A `certificateId` prop fails with `CertificateUnsupported` (reason `adoption`).

## Where certificates are made

- The provider makes a certificate on the server that `serverId` selects. For example, `serverId: edge.serverId` places it on the server named by `edge.serverId`. If you omit `serverId`, the provider makes the certificate on the Dokploy server.
- The provider makes certificates only on a self-hosted instance. Dokploy Cloud fails with `CertificateUnsupported` (reason `cloud`) before any write.
- The provider leaves Dokploy's own renewal, `autoRenew`, off. Dokploy v0.32.0 removed that setting.

Traefik on that server serves the certificate by SNI for every name that its leaf covers, whatever a domain's `certificateType` is.

## Remote servers

Before the create and right before each write or delete, the provider reads the server and its Swarm. The server must be active, be a deploy server, and have an SSH key. Its Swarm must have exactly one node, a ready and active manager. Otherwise the deploy or destroy fails with `WorkloadServerUnusable` and sends nothing.

If the provider cannot reach the server, the deploy or destroy fails the read and sends nothing. The provider does not treat the failed read as evidence that there is no certificate.

State records the `serverId` and `nodeId` before the provider sends the create. A later write or delete, including one for a create whose answer was lost, acts only on that recorded node. If the server reports another node, the operation fails with `WorkloadServerUnusable` (reason `node-changed`).

These checks follow the Dokploy v0.31.4 source, and their tests use a fake. The live test in `test/live/remote/Certificate.test.ts` has not run. The provider's certificate resource has not been tested against a remote server.

Dokploy writes the key file with the SSH user's default file mode. That mode commonly lets every local account read the file. A server that holds a certificate should therefore be dedicated to Dokploy. See [Limitations](../limitations.md).

## Traefik reloads

Traefik loads a new, changed, or removed certificate only after a file directly in its dynamic directory changes.

- `revision` changes whenever a write changes the chain that Dokploy holds. That includes a renewal that only adds intermediates. A remote write can also change the revision when it repairs the chain file.
- Pass `revision` as `certificateRevision` to every application domain that the certificate serves. The domain then depends on the certificate.
- Because of that dependency, the provider makes a new certificate before the domain.
- After a rotated pair, the same deploy writes the domain with unchanged values, which rewrites the domain's file.
- The domain records the revision once Dokploy answers that write. If Dokploy refuses that write, the next deploy sends it again.
- `https: true` with `certificateType: "none"` is allowed only on a domain with `certificateRevision`.
- Compose domains are labels, not files, and do not trigger a reload.

Dokploy answers success even when it fails to write the Traefik file, and logs the failure only on the server.

### Check what Traefik serves

1. Run `openssl s_client -connect <server>:443 -servername <host> -showcerts </dev/null`. The command prints every certificate that Traefik presents, the leaf first.
2. Compare the leaf's `openssl x509 -noout -fingerprint -sha256` with the certificate's `fingerprint` attribute. The attribute is the same SHA-256 in lowercase hex without colons.
3. Compare the intermediates after the leaf with the intermediates in your chain. A renewal that changes only the intermediates keeps the leaf, and its fingerprint, the same.

## Coverage

The provider protects hosts from losing their only certificate. It checks coverage before a write that changes the chain and before a delete. On a remote server, the check also considers the chain file that the write replaces.

The provider checks only hosts that the certificate's Traefik routes for the organization. The `https` and `certificateType` settings do not affect which hosts count.

| Host | Traefik that routes it |
|---|---|
| Application or Compose domain | The Traefik of the server where its application or Compose service runs. |
| Preview deployment domain | The Traefik of the application's server. |
| The Dokploy panel's host from the web server settings | The Traefik of the Dokploy server. |

When the change would leave a covered host with no certificate, the deploy or destroy fails with `CertificateInUse` and changes nothing. The error names each affected domain's id and host. The id is `null` for the panel's host.

A name covers a host in these cases:

- The name equals the host, ignoring case and a trailing dot.
- The name is `*.` followed by the host's parent domain, one label deep.

Another certificate counts as cover only when all of these conditions hold:

- It is on the same Traefik. A certificate on the Dokploy server cannot cover a host that a remote server routes or make the removal of that server's only certificate safe. The reverse also holds.
- Its chain parses.
- Its leaf's validity has begun and has not ended.
- Its name holds neither an Alchemy marker nor a create token. An Alchemy run, including the current destroy, may delete a certificate with either name. When deleting a late duplicate, the provider can count the certificate it is keeping. On a remote server, it counts that certificate only after verifying its write.

### Registrations that share Traefik

Dokploy can register the same machine more than once. Those registrations share a Swarm node, one Traefik, and one certificate directory.

- For another registration that routes a host the change could leave uncovered, the provider reads `cluster.getNodes`. If the registration reports the recorded node, its hosts and certificates count with those on the certificate's own registration.
- A failed node read of a registration with an affected host fails the rotation or delete.
- The provider checks fallback certificates on registrations that already match the recorded node first. If a host still needs cover, the provider checks other registrations with a matching fallback, even if they have no routes of their own.
- A fallback on another registration counts only if that registration reports the recorded node. Its chain file on that node must also hold the chain in its row.
- If the node read fails for a registration that matters only as a fallback, the provider cannot count that fallback. The failure stops the change only if no other certificate has been verified for the host.

### Coverage of remote chain files

Dokploy saves the row before it writes the files. On a remote server, a row alone does not show what Traefik serves. A fallback certificate counts only while its file on the recorded node holds the chain in its row.

Before a delete that checks coverage, the provider checks the certificate's own chain file. If the file holds the row's chain, the provider can use the row's leaf. If the provider confirms the file is gone, the certificate serves nothing. Otherwise the delete fails with `CertificateCoverageUnknown` (reason `files`). Deploy the chain the row holds to write the file again.

A failed `cat` cannot distinguish a missing file from an unreadable file. The provider confirms absence only if a Traefik directory listing shows the certificate's folder without the chain file or confirms the folder is gone. The file read and the listing take place between the same two node reads.

Every remote update sends both the chain and the key. The file can differ from the row after an incomplete dashboard rotation, a failed write, or a manual file change. Even for a new encoding of the same key, the provider reads the chain file on the recorded node before writing.

- If the file already holds the declared chain, the write does not change the chain Traefik serves. The provider checks no host. If the row also holds the declared chain, a key-only write keeps the `revision` unless the provider still needs to verify the files.
- If the provider confirms that the file is gone, the file serves no host. If the file holds a different chain and there are routed hosts to check, coverage uses that file's leaf rather than the row's leaf.
- If the provider cannot verify what the file holds or that it is gone, the deploy fails with `CertificateCoverageUnknown` (reason `files`). An invalid chain in the file fails the same way if the coverage check needs its leaf.
- If the provider writes a chain file that did not already hold the declared chain, the write gets a new `revision`.

### Coverage refusals

The coverage read needs an owner or admin API key. Another role fails with `CertificateUnsupported` (reason `role`) before the first write, and later with `ReferenceInventoryIncomplete`. If the provider cannot read a domain, the inventory check also fails. The provider changes nothing on a partial view.

| `CertificateCoverageUnknown` reason | Condition |
|---|---|
| `leaf` | The live row is not listed or its chain does not parse when the check needs the row's leaf. |
| `preview` | A preview deployment on the same Traefik links no domain. |
| `organizations` | `organization.all` lists more than one organization for the API key's user. |
| `files` | The provider cannot establish coverage from the remote chain file. |

Dokploy routes a preview's host before it links the domain. An interrupted preview create can therefore leave a routed host that no read shows.

For a remote certificate, the provider skips previews on the Dokploy server. For a certificate on the Dokploy server, it skips previews on remote servers. If the provider cannot read a remote application's previews, it checks whether that application's server runs another Traefik. The change fails unless that server lists at least one node and none match the certificate's node. An empty node list proves nothing. Once the provider shows that a server runs another Traefik, it skips preview reads for the rest of that server's applications.

Every organization on the instance shares the Traefik of the Dokploy server. Dokploy shows an API key only the domains of its active organization. When `organization.all` lists more than one organization for the key's user, a rotation or delete that checks coverage fails. Organizations that the user does not belong to are invisible to the key. If the instance has any, check their domains by hand before rotating or deleting a certificate.

## Writes

A create runs these steps:

1. The provider records a random token in state.
2. It sends the pair with the token in `name`.
3. It sends a full write with the ownership marker in `name`, and the pair.
4. It reads the row. A chain or name that the row does not hold fails with `CertificateWriteNotApplied`.

After an interrupted create, the provider finds the certificate again only by the token. Two rows that hold the token fail with `CertificateOwnershipAmbiguous`.

State keeps the token after the marker replaces it. A lost create can make a row after the retry made its own row. The next deploy deletes that extra row, even a deploy with nothing to change. Destroy deletes it too. Remote creates whose answers were lost are not retried.

A `privateKey` prop that differs from the last one deployed, such as the same key in another encoding, sends the pair again. If the chain did not change, the write keeps the `revision`, subject to the [remote file checks](#remote-files).

### Unsettled remote creates

After accepting a remote create, Dokploy saves the row and writes the files over SSH. If the reply is lost, that request may still make the row and write the files. The provider does not resend it. If the deploy finds no row with the token, it fails with `CertificateCreateUnsettled` (reason `no-row`).

If the deploy or destroy finds the token in a row, the provider checks that the create script ran to the end on the recorded node. It does not update or delete the row before that check passes. Dokploy writes the chain, then the key, then the Traefik config. The chain file alone is insufficient. The original create could still write its key next to a chain that a later update wrote.

Between two reads of the recorded node, the provider checks the files in this order:

1. The Traefik config must match the config that Dokploy writes for that folder. It must name the folder's chain and key files.
2. The chain file must contain data. The provider does not read the key file because that read would return the private key.

The provider waits up to a minute for those files. If the files do not pass the checks, it fails with `CertificateCreateUnsettled` (reason `files`) and names the row and token. State keeps the attempt in either case. Run again once the files are there.

Do not save the certificate in the dashboard while its create is unsettled. The dashboard uses the same script and could write files that pass the provider's check. The original create could then still overwrite the key from a later rotation.

If the files never appear, check whether Dokploy can reach the server. Once no request from the create can still be running, recover as follows:

1. Delete any row with the token in the dashboard.
2. Check that the certificate's folder under `/etc/dokploy/traefik/dynamic/certificates/` is gone.
3. Run `alchemy state rm <stack>/<stage>/<resource>` to forget just this resource.

If the provider proves the create did not reach Dokploy, it can send the create again. A failed node read just before sending or a refusal of the create's input establishes this. Before retrying, the provider checks that the server still reports the node recorded for the attempt. It reads the node again just before sending. If the server reports another node, the deploy fails with `WorkloadServerUnusable` (reason `node-changed`) and sends nothing.

### Remote files

Dokploy writes the chain, the key, and the Traefik config in one SSH script. The script returns the result of its last command, the config write. A failed chain or key write can therefore answer success.

After the full write, the provider reads the chain file by path with `settings.readTraefikFile`, between two reads of the recorded node. It keeps only the SHA-256, computed inside the read's span. No span holds the file contents. The provider does not read the key file, so it does not detect a failed key write that the script hides.

The write fails with `CertificateFilesNotWritten` for these reasons:

| Reason | Condition |
|---|---|
| `missing` | The read reports no chain file. |
| `mismatch` | The file holds another chain. |
| `unverified` | The provider cannot verify the file read. |

Before sending the write, the provider records `filesUnverified` in state. Only a write whose chain file reads back as sent clears the flag. While the flag is set, every deploy attempts to write the pair again, even when the props, state, and row agree. For example, the deploy can restore the declared chain in the row after a dashboard rotation but fail to write the chain file. The write that clears the flag gets a new `revision`.

A plan that finds nothing else to change also checks the chain file on the recorded node. If the file does not hold the row's chain or the plan cannot read it, the plan asks for a write. The deploy checks the server before sending anything.

## Drift

- The next deploy writes back a chain that was changed in the dashboard, with a new `revision`. Drift detection reports the change, because `read` returns the digest of the chain that Dokploy holds.
- A chain with anything other than PEM certificate blocks that parse and whitespace reads as `unknown`. That includes a chain with all or part of a private key after it. The provider records, logs, and traces no digest of that content because a digest would fingerprint the key.
- On a remote server, drift detection checks the node and the chain file before reporting the certificate unchanged. Another node fails with `WorkloadServerUnusable` (reason `node-changed`). If the file cannot be read or does not hold the row's chain, drift detection reports drift.
- Drift repair cannot record the remote file check first, so it sends no remote write. It fails with `CertificateRepairNeedsDeploy` (reason `write`). The next deploy writes the pair and reads the chain file back. A write that repairs the chain file gets a new `revision`.
- Drift repair does not make a gone certificate again. It fails with `CertificateRepairNeedsDeploy` (reason `create`), and a deploy makes the certificate.

## Renames and type changes

- `renamedFrom` fails with `CertificateRenameUnsupported`.
- A logical id whose state records another resource type fails with `CertificateTypeChanged`.

Neither failure changes anything.

## Destroy

- The row must still hold the marker on the instance and organization that state records. Before the marker was written, the row must hold the create's token or the ownership marker from a write whose answer was lost.
- A row that is still there after the delete fails with `CertificateDeleteUnconfirmed`.
- A certificate that is already gone counts as deleted on the Dokploy server. A remote certificate has the additional checks below.
- Traefik keeps serving a deleted certificate until its next reload, such as a domain write.

### Confirming remote removal

Dokploy deletes a remote certificate's files before it deletes the row. If the SSH command fails, Dokploy fails the delete. If someone removes the server registration in the dashboard, Dokploy deletes the certificate rows but leaves the files on the machine.

After Dokploy accepts a delete, the provider checks that the row is gone. If destroy finds the row already gone before sending a delete, the provider checks the files instead. Drift detection and replacement planning also check the files when they find no row. The server must still report the recorded node. The provider calls `settings.readDirectories` to list the Traefik directory by name between two reads of that node. The listing must omit the certificate's folder and show something else in the parent directory.

In Dokploy v0.31.4, a directory that Dokploy cannot read looks empty. An empty listing therefore proves nothing. A listing with directories but no entries for them fails the read.

If the provider cannot confirm removal, it fails with `CertificateRemovalUnconfirmed`. State keeps the certificate, and the provider changes nothing.

| Reason | Condition |
|---|---|
| `server` | The provider cannot verify the server and recorded node for the removal check. |
| `present` | The certificate's directory is still present. |
| `unproven` | The listing does not prove that the certificate's directory is absent. |
| `unverified` | The provider cannot verify the directory listing. |
| `pending` | A create whose answer was lost may still make its row and files. |

If destroy finds no row after a create whose answer was lost, state keeps the attempt with reason `pending`. No read proves that the create will not arrive. A deploy looks for a row that holds the attempt token. Destroy drops an attempt with no row only if the provider proves no create reached Dokploy and the server still reports the recorded node. A failed node read immediately before sending or a refusal of the create's input can prove that nothing reached Dokploy.

If a certificate directory remains, remove it by hand under `/etc/dokploy/traefik/dynamic/certificates/` on the machine state records. Then run destroy again.

If the certificate was the server's only certificate, removing it leaves an empty parent directory. The listing cannot prove removal and the provider reports reason `unproven`. Check the machine by hand, then run `alchemy state rm <stack>/<stage>/<resource>` to forget just this resource. If the machine is gone for good, use that command as a last resort. It changes state only.

## Replacement

A certificate never moves because Dokploy's update takes no server. For an existing certificate, changing, adding, or removing `serverId` fails the plan with `CertificateServerChanged`. The plan fails the same way if it cannot yet resolve the declared server id. Declare a new certificate on the other server instead.

The next deploy makes a certificate that was deleted outside the stack again, with a new id. For a remote certificate, the provider first [confirms removal](#confirming-remote-removal).

## Nuke

For `alchemy unsafe nuke`, `list` returns every certificate that an Alchemy stack created on the target. It finds them by their marker, under the same `DOKPLOY_NUKE_ORIGIN` check as [`Dokploy.Compose`](compose.md#nuke).

- Nuke deletes certificates after applications and Compose services, whose deletes take their domains with them.
- A certificate's delete fails while a host that it covers still has no other certificate.
- Nuke lists remote certificates but fails to delete them with `CertificateNukeRemoteRefused`. The error names the certificate and server. Nuke sends no delete for that certificate.
- Nuke has no state and does not know which node holds the files. It cannot verify that the files are gone or determine which chain files the coverage check may trust. Destroy the certificate from the stack that created it.
