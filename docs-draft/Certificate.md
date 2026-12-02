### `Dokploy.Certificate`

A TLS certificate and its private key. Dokploy writes them to Traefik's dynamic directory on the Dokploy server, and Traefik serves the certificate by SNI for every name its leaf covers, whatever a domain's `certificateType`. The provider never generates a certificate: pass a pair from your certificate authority.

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

- **Props.** Both props are `Redacted`. Before any request, the chain must parse as PEM, the leaf must not have expired and must name at least one DNS host, and the key must parse and belong to the leaf. Otherwise the deploy fails with `CertificateInvalidProps`, which names the field and a reason (`parse`, `expired`, `no-names` or `key-mismatch`) and never a value. A `certificateId` fails with `CertificateUnsupported` (reason `adoption`): existing certificates cannot be adopted.
- **Traefik reloads.** Traefik loads a new, changed or removed certificate only after a file directly in its dynamic directory changes. `revision` changes whenever a write changes the chain Dokploy holds, a renewal that only adds intermediates included. Pass it to every application domain the certificate serves as `certificateRevision`. The domain then depends on the certificate, so a new certificate is made before the domain, and a rotated pair is followed in the same deploy by a domain write with unchanged values, which rewrites the domain's file. The domain records the revision only after that write succeeds, so a failed write is sent again on the next deploy. `https: true` with `certificateType: "none"` is allowed only on a domain with `certificateRevision`. Compose domains are labels, not files, and do not trigger a reload.
- **Coverage.** Before a write that changes the chain, and before a delete, the provider reads the names the live leaf covers and every application and Compose domain of the organization, whatever its `https` and `certificateType`. When a domain whose host the leaf covers would be left with no other certificate covering it, the deploy or destroy fails with `CertificateInUse`, naming each domain's id and host, and changes nothing. A name covers a host when it is equal, ignoring case and a trailing dot, or when it is `*.` and the host's parent domain, one label deep. That read needs an owner or admin API key; another role fails with `CertificateUnsupported` (reason `role`) before the first write, and later with `ReferenceInventoryIncomplete`. A domain that cannot be read fails the same way, so nothing is changed on a partial view.
- **Writes.** A create sends the pair with a random token in `name`, after the token is in state. A full write follows with the ownership marker in `name` and the pair, then a read: a chain or name the row does not hold fails with `CertificateWriteNotApplied`. After an interrupted create, the certificate is found again only by that token; two rows holding it fail with `CertificateOwnershipAmbiguous`. State keeps the token after the marker replaces it, so a row a lost create made after its retry made its own is deleted by the next deploy, one with nothing to change included, and by destroy. A chain changed in the dashboard is written back on the next deploy, with a new `revision`. A certificate deleted outside the stack is made again on the next deploy, with a new id. Drift repair does not make a gone certificate again: it fails with `CertificateRepairNeedsDeploy`, and a deploy makes it.
- **Where.** Certificates are made on the Dokploy server itself, never on a remote server, and only on a self-hosted instance: Dokploy Cloud fails with `CertificateUnsupported` (reason `cloud`) before any write. Dokploy's own renewal (`autoRenew`) is left off.
- **Attributes.** `certificateId`, `certificatePath` (the folder under Traefik's `dynamic/certificates/`), `names` (the leaf's DNS names, lowercase), `notAfter`, `fingerprint` (SHA-256 of the leaf), `chainSha256`, `revision`, `target`, `markerValue` and, until the marker is written, `attempt`. The chain is recorded only as its SHA-256. The private key never reaches attributes, an error, a log or a span, and the provider never decodes it from a read. Both props sit in state as given, so use a state store approved for secrets.
- **Ownership.** A row whose `name` no longer holds this resource's marker fails every write and destroy with `CertificateOwnershipChanged`, and is not changed.
- **Destroy.** The row must still hold the marker, or before the marker was written the create's token, on the instance and organization state records. A row still there after the delete fails with `CertificateDeleteUnconfirmed`. A certificate already gone counts as deleted. Traefik keeps serving a deleted certificate until its next reload, such as a domain write.
- `renamedFrom` fails with `CertificateRenameUnsupported`, and a logical id whose state records another resource type fails with `CertificateTypeChanged`. Neither changes anything.
- For `alchemy unsafe nuke`, `list` returns every certificate an Alchemy stack created on the target, by its marker, under the same `DOKPLOY_NUKE_ORIGIN` check as Compose. Nuke deletes domains before certificates, and refuses a certificate's delete while a domain it covers has no other.

Changes elsewhere in the README:

- `Dokploy.Domain`: add `certificateRevision` to the example's comments and replace "`https: true` needs `certificateType: "letsencrypt"`" with "`https: true` needs `certificateType: "letsencrypt"` unless `certificateRevision` is set". Add: "A change of `certificateRevision` alone sends the domain's current values again, which makes Traefik load the certificate's new chain. The revision is recorded only after that write succeeds."
- Errors: "A certificate has its own: `CertificateInvalidProps`, `CertificateUnsupported`, `CertificateInUse`, `CertificateOwnershipAmbiguous`, `CertificateOwnershipChanged`, `CertificateWriteNotApplied`, `CertificateDeleteUnconfirmed`, `CertificateRepairNeedsDeploy`, `CertificateRenameUnsupported` and `CertificateTypeChanged`."
- Limitations: "A certificate's private key sits in state, since the engine stores the props as they are. Traefik loads a certificate change only after a domain write, so a certificate that serves only Compose domains, or no domain, is loaded at the next write of any application domain."
