# Self-hosting files

The Docker Compose files, the `.env` template and the sign-up guide of a self-hosted Appstrate instance. The guide itself is the
[Self-Hosting](https://docs.appstrate.com/self-hosting) section of the documentation.

To install an instance:

```bash
curl -fsSL https://get.appstrate.dev | bash   # installs the `appstrate` CLI
appstrate install                             # asks for a tier, then installs and starts the instance
```

[Install](https://docs.appstrate.com/get-started/install) covers the tiers, what the host needs, unattended installs and the first
account.

## What is in this directory

| File                                                                                                                                   | What it is                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| [`docker-compose.tier1.yml`](./docker-compose.tier1.yml), [`tier2`](./docker-compose.tier2.yml), [`tier3`](./docker-compose.tier3.yml) | The templates `appstrate install` writes: PostgreSQL; PostgreSQL and Redis (recommended on one node); PostgreSQL, Redis and MinIO          |
| [`docker-compose.yml`](./docker-compose.yml)                                                                                           | The Tier 3 stack to start by hand, below                                                                                                   |
| [`.env.example`](./.env.example)                                                                                                       | The variables these files read. The full list is in [Environment Variables](https://docs.appstrate.com/self-hosting/environment-variables) |
| [`AUTH_MODES.md`](./AUTH_MODES.md)                                                                                                     | Who can sign up: open or closed instance, the first owner, platform admins, domain restrictions                                            |

## Start the stack by hand

You need Docker Engine 29.7.1 or newer with Compose v2, access to `/var/run/docker.sock` and at least 4 GB of available RAM.

1. Create the environment file:

   ```bash
   cp .env.example .env
   ```

2. Replace the placeholders. Generate each value with the command beside it, and uncomment `MINIO_ROOT_PASSWORD`:

   | Variable                                                                                               | Command                   |
   | ------------------------------------------------------------------------------------------------------ | ------------------------- |
   | `POSTGRES_PASSWORD`, `MINIO_ROOT_PASSWORD`                                                             | `openssl rand -hex 24`    |
   | `BETTER_AUTH_SECRET`, `RUN_TOKEN_SECRET`, `UPLOAD_SIGNING_SECRET`, `CONNECT_SESSION_SECRET`            | `openssl rand -hex 32`    |
   | `CONNECTION_ENCRYPTION_KEY` (32 bytes in base64; without it, stored credentials can no longer be read) | `openssl rand -base64 32` |

3. Uncomment `SANDBOX_ADAPTER=docker` to give runs a sandbox: the terminal and file tools, and the integrations that run locally.
   Left unset, the instance refuses at launch the agents that need one.

4. Start the stack, then open <http://localhost:3000>:

   ```bash
   docker compose up -d
   ```

## Verify the installer

`curl … | bash` trusts TLS and the host of `get.appstrate.dev`. Two signatures let you check more than that. The script itself
then checks the CLI binary it downloads, however you start it.

**With minisign.** The one-liner below downloads the installer, checks its signature and runs it:

```bash
curl -fsSL https://get.appstrate.dev/verify.sh | bash
```

Or step by step:

```bash
curl -fsSLo install.sh         https://get.appstrate.dev/install.sh
curl -fsSLo install.sh.minisig https://get.appstrate.dev/install.sh.minisig
curl -fsSLo appstrate.pub      https://raw.githubusercontent.com/appstrate/appstrate/main/scripts/appstrate.pub

minisign -Vm install.sh -p appstrate.pub
bash install.sh
```

The public key is `RWT6xCZCCP/yHolAgDuDqBssxUflw7gInlZlaXEfQ4cFi5XN0KCtKr0e` (fingerprint `1EF2FF084226C4FA`). It is served at
`https://get.appstrate.dev/appstrate.pub` too, but a key read from this repository does not depend on the host that serves the
installer.

**With GitHub build provenance.** The installer is attested by the workflow that published it, so there is no key to handle:

```bash
curl -fsSLo install.sh https://get.appstrate.dev/install.sh
gh attestation verify install.sh --owner appstrate
bash install.sh
```

## Operate the instance

| Task                                                         | Page                                                                                 |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Put a reverse proxy in front, back up, run several instances | [Docker Compose](https://docs.appstrate.com/self-hosting/docker-compose)             |
| Prepare a public instance                                    | [Production checklist](https://docs.appstrate.com/self-hosting/production-checklist) |
| Store files on S3, R2 or MinIO                               | [Object storage](https://docs.appstrate.com/self-hosting/object-storage)             |
| Upgrade, with or without data scripts                        | [Upgrading](https://docs.appstrate.com/self-hosting/upgrading)                       |
| Run sandboxes in microVMs                                    | [Firecracker](https://docs.appstrate.com/self-hosting/firecracker)                   |
| Repair (Docker network pool exhausted, MinIO crash-loops)    | [Troubleshooting](https://docs.appstrate.com/self-hosting/troubleshooting)           |
