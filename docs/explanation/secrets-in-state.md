# Secrets in state

The state of a stack holds secrets in plain text unless the state store encrypts them. This page explains which secrets, why the provider cannot avoid it, and what the provider does to keep secrets out of everything else.

## What the state holds

Alchemy's engine stores the props of each resource as they are. Every secret that you pass as a prop is therefore in state:

- Application env values and pull passwords, and the content of an application's managed files.
- Database passwords, LibSQL passwords included, and the database passwords that a Service binds. A password from `Alchemy.Random` is also in the Random's own row.
- BasicAuth passwords.
- Compose files and env.
- SSH private keys that you give, and certificate private keys.
- Notification and Git connection secrets.
- The first passwords of members.
- AI, DNS, vault, and telemetry provider secrets.

Three attributes are secrets too, because the resource exists to produce them: an API key's `key`, and an invitation's `invitationId` and `link`.

## Why the provider needs the secret in state

The provider never reads a secret back from Dokploy to compare it. Dokploy masks some secrets in its answers and leaves others out. Where Dokploy does return a secret, the provider keeps only whether one is set. A BasicAuth entry is the exception: Dokploy returns its password in plain text, and the provider reads it straight into `Redacted` to compare it with the declared one.

The provider therefore sends the declared secret with every write. It learns that a secret changed only by comparing the props of this deploy with the props in state. Without the old prop, the provider could not tell an unchanged secret from a changed one.

A consequence is that the provider does not see a secret that someone changes in the dashboard. The next deploy that writes, for any reason, puts the declared secret back.

## What the provider keeps secrets out of

State is the one place where secrets must be. The provider works to keep them out of every other place.

- **Plans.** A secret prop must be a `Redacted` value. The provider refuses a plain string when the resource is declared, before the plan can print it.
- **Attributes.** Other attributes hold no secret. An application and a database expose only a random `envRevision` and `passwordRevision`, so that other resources can react to a change.
- **Errors.** An error names the field that is wrong, and never its value. `RequestFailed` carries none of Dokploy's text, because Dokploy quotes input and SQL in its messages.
- **Logs and traces.** SDK calls run with the log level at `Info` or higher and with tracing off. The SDK's debug lines carry payloads such as env strings.
- **Workload logs.** `readApplicationLogs` and `readComposeLogs` return the text as `Redacted`. Do not put it in state or outputs.
- **Create attempts.** A redirect's or BasicAuth entry's create intent records the target, the application, row ids, and a random marker, never a password.
- **URLs.** The provider refuses a URL with a user name and password where state or a plan would show it. A URL of that kind that was saved in the dashboard shows as hidden text.
- **Other servers.** A change that would send a stored credential to another origin fails unless you confirm it. Examples are `AiProviderCredentialAtNewUrl` and `VaultProviderCredentialReused`. The HTTP client also refuses redirects, because `fetch` keeps the API key header on a redirect.

One attribute is weaker than the rest. A project's `envRevision` is the SHA-256 of its env string. Someone who reads state can guess a short secret from that digest. That is one more reason to treat state as secret.

## What you have to do

Use a state store that is approved for secrets. It should encrypt the state and limit who can read it.

`Alchemy.localState()` writes the state to `.alchemy/` in the working directory, without encryption. That is fine for a trial on a disposable instance. Do not commit the folder, and do not copy it to a shared place.

## What state does not decide

Protecting state does not hide a secret from people who can reach it another way.

- Dokploy shows many stored values to every owner and admin of the organization.
- Anyone who can read an application in Dokploy, or inspect its containers in Docker, can read its env. That includes the connection URLs of [database bindings](../reference/resources/service.md#what-private-means).
- A Docker login on the Dokploy server is server-wide. See [Limitations](../reference/limitations.md#registries).
