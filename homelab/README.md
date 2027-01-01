# Forge on one machine

This is Forge without Kubernetes and without Kafka: everything runs in Docker on one Linux machine,
and a Claude plan is enough to pay for the agents. This is the guide of version @VERSION@.

- [Read this first: security](#read-this-first-security)
- [What you need](#what-you-need)
- [Install](#install)
- [Paying for runs](#paying-for-runs): [Claude plan](#claude-plan), [API key](#api-key), [LiteLLM](#litellm)
- [Sign-in](#sign-in)
- [Several organizations](#several-organizations)
- [Limits](#limits)
- [Upgrade](#upgrade), [back up](#back-up), [remove](#remove)
- [When something does not work](#when-something-does-not-work)

## Read this first: security

- **With sign-in off, an agent could approve and merge its own work.** Nothing filters what agents ask
  of Forge then. Sign-in is off until you [turn it on](#sign-in).
- **With sign-in off, anyone who opens the UI is an admin.** It listens only on this machine
  (`127.0.0.1`). Keep it there, or turn sign-in on first.
- **The controller holds the Docker socket, which is root on this machine.** It does not run as root
  itself, but the socket's group gives it the same power. Agents never get the socket.
- **Protect your main branch.** Require a review and your checks there, as for the
  [Helm install](https://github.com/Grey-Mother/grey-mother#letting-the-github-app-merge).
- **Agents run code from your repositories.** A firewall keeps them off your network and off this
  machine. They can still send data to any public address over HTTPS.

## What you need

- A Linux machine with [Docker Engine](https://docs.docker.com/engine/install/) 25 or newer and Docker
  Compose 2.24 or newer. Docker must use iptables for its firewall, which it does by default.
- A GitHub App, installed on the repositories the agents may work on. The steps are in the
  [agent's README](https://github.com/Grey-Mother/agent#1-create-a-github-app), and the permissions it
  needs in the [main README](https://github.com/Grey-Mother/grey-mother#-what-you-need-first).
- A Claude plan, or an Anthropic API key.

## Install

1. **Download and unpack the bundle.**

   ```bash
   curl -fLO https://github.com/Grey-Mother/grey-mother/releases/download/v@VERSION@/forge-homelab-@VERSION@.tar.gz
   mkdir -p forge
   tar -xzf forge-homelab-@VERSION@.tar.gz -C forge --strip-components=1
   cd forge
   ```

2. **Add the GitHub App.** Put its ID, your organization's name as GitHub spells it, and a private key
   into `files/github-app/`. The last command gives the files to user 1000, which is who Forge and the
   agents run as:

   ```bash
   mkdir -p files/github-app
   echo 123456 > files/github-app/app-id
   echo my-org > files/github-app/org
   cp ~/Downloads/my-app.private-key.pem files/github-app/private-key.pem
   chmod 600 files/github-app/*
   chmod 700 files/github-app
   sudo chown -R 1000:1000 files/github-app
   ```

3. **Write the settings.** Copy the example and fill in the six required settings:

   ```bash
   cp .env.example .env
   chmod 600 .env
   ```

   | Setting | Value |
   |---|---|
   | `GITHUB_ORG` | Your organization's name, as in the file `org` |
   | `POSTGRES_PASSWORD`, `CONTROLLER_TOKEN`, `AI_CREDENTIALS_KEY` | Run `openssl rand -hex 32` once for each |
   | `DOCKER_FILES_DIR` | What `echo "$PWD/files"` prints |
   | `DOCKER_GID` | What `stat -c %g /var/run/docker.sock` prints |

4. **Start it.** The first start downloads the images. The agents' image comes with the first run.

   ```bash
   docker compose up -d
   ```

5. **Open <http://localhost:8080>**, and [choose who pays](#paying-for-runs) before you start a ticket.
   On a server without a screen, forward the port from your own computer first:
   `ssh -L 8080:localhost:8080 <server>`.

## Paying for runs

### Claude plan

1. Run `claude setup-token` on a computer with [Claude Code](https://code.claude.com/docs) and sign in.
   It prints a token that starts with `sk-ant-oat01-`.
2. Save the token on the UI's Settings page.

The plan covers only `claude-*` models, and budgets do not count its runs. Keep `AI_CREDENTIALS_KEY`:
with another key you have to save the token again.

### API key

Set these in `.env` and run `docker compose up -d` again:

```bash
LLM_BASE_URL=https://api.anthropic.com/v1
LLM_API_KEY=sk-ant-api03-...
```

A ticket whose creator saved a Claude plan still uses that plan. Delete the token in Settings to use
the key.

### LiteLLM

[LiteLLM](https://github.com/BerriAI/litellm) runs next to Forge when you ask for it. It reports what
each run cost, and it can offer models of other providers. Set these in `.env`:

```bash
ANTHROPIC_API_KEY=sk-ant-api03-...
# sk- followed by what "openssl rand -hex 32" prints
LITELLM_MASTER_KEY=sk-...
LLM_BASE_URL=http://litellm:4000/v1
# The same as LITELLM_MASTER_KEY
LLM_API_KEY=sk-...
```

Then start it, and add `--profile litellm` to every later `docker compose` command too:

```bash
docker compose --profile litellm up -d
```

- **Models** are listed one by one in `litellm/config.yaml`. Forge ignores wildcards such as
  `anthropic/*`. After a change, run
  `docker compose --profile litellm up -d --force-recreate litellm`.
- **There are no virtual keys in this setup, so the agents hold the master key.** Set a spending limit
  at your provider. LiteLLM does not start without `LITELLM_MASTER_KEY`.
- **LiteLLM is behind the agents' firewall**, so it cannot offer a model that runs on your network.

## Sign-in

People sign in with Google, or with another OpenID Connect provider. Create the client as in
[Setting up sign-in](https://github.com/Grey-Mother/grey-mother#setting-up-sign-in), with the redirect
address `<PUBLIC_URL>/api/v1/auth/callback`. Then set in `.env`:

```bash
CLUSTER=production
AUTH_DISABLED=false
PUBLIC_URL=https://forge.example.com
OIDC_CLIENT_ID=...
OIDC_CLIENT_SECRET=...
ADMIN_EMAILS=you@example.com
```

Run `docker compose up -d` again. `PUBLIC_URL` must be an `https` address, unless it is
`http://localhost:8080`. The bundle has no TLS of its own: put a reverse proxy you trust in front of
port 8080. When the proxy is on another machine, set `UI_BIND` to an address of this one.

## Several organizations

Each organization has its own GitHub App.

1. Make one folder per organization, `files/github-app-<org>/`, with the name in lower case. The
   [files](files/README.md) in it are the same as for one.
2. Set both in `.env`, in lower case. `GITHUB_ORG` is the one a ticket uses when it names none:

   ```bash
   GITHUB_ORG=acme
   DOCKER_GITHUB_ORGANIZATIONS=acme,acme-labs
   ```

3. `compose.yaml` gives Forge only the folder of `GITHUB_ORG`. Add the others in a file
   `compose.override.yaml` next to it, with one entry for each:

   ```yaml
   services:
     forge:
       volumes:
         - type: bind
           source: ${DOCKER_FILES_DIR}/github-app-acme-labs
           target: /etc/forge/github/acme-labs
           read_only: true
           bind: { create_host_path: false }
   ```

4. Run `docker compose up -d`.

## Limits

- **One run works at a time.** The others wait, for up to 24 hours; after that Forge fails them. A run
  that is really stuck also shows as waiting for that long: stop it in the UI.
- **Only Linux with Docker Engine is tested.** Docker Desktop and rootless Docker are not.
- **Memory is not measured.** An agent may use up to 6 GB, on top of Forge itself.
- **Costs may show $0 without LiteLLM.** Put the model's prices in `LLM_MODEL_OPTIONS`, in the format
  of [OpenCode's](https://opencode.ai/docs/models/) model options.
- **Agents reach nothing on your network**, so a package registry or a gateway there does not work for
  them.

## Upgrade

[Back up](#back-up) first: the database moves to the new version, and [restoring the backup](#back-up)
is the only way back. Then unpack the new version over the old one. Your `.env`, `compose.override.yaml`,
`files/github-app*` and data stay; `litellm/config.yaml` is replaced, so keep a copy if you changed it.

```bash
tar -xzf forge-homelab-<new version>.tar.gz -C forge --strip-components=1
cd forge
docker compose up -d
```

## Back up

Keep `.env`, `files/` and `compose.override.yaml` if you have one, and a copy of the database:

```bash
(umask 077 && rm -f forge.dump.new &&
  docker compose exec -T postgres pg_dump -U forge -Fc forge > forge.dump.new) &&
  mv forge.dump.new forge.dump
```

When this fails, the copy you already had stays as it was.

To restore it, use the version of the bundle the copy was made with. To undo an upgrade, unpack the old
version over the new one first, and do not start it before the copy is back. This replaces the whole
database, but only once the copy is restored next to it. When a command fails, the next ones do not
run: solve that, and run them all again before you start Forge:

```bash
docker compose stop forge forge-controller &&
  docker compose up -d --wait postgres &&
  docker compose exec -T postgres dropdb -U forge --if-exists forge_restored &&
  docker compose exec -T postgres createdb -U forge forge_restored &&
  docker compose exec -T postgres pg_restore -U forge -d forge_restored --single-transaction < forge.dump &&
  docker compose exec -T postgres dropdb -U forge --if-exists --force forge &&
  docker compose exec -T postgres psql -U forge -d postgres -c 'ALTER DATABASE forge_restored RENAME TO forge' &&
  docker compose up -d
```

## Remove

This deletes every ticket:

```bash
docker compose stop forge-controller
docker ps -aq --filter label=forge.owner=forge | xargs -r docker rm -f
docker volume ls -q --filter label=forge.owner=forge | xargs -r docker volume rm
docker compose --profile litellm down --volumes
```

The firewall's rules stay until the next reboot and match nothing.

## When something does not work

`docker compose ps` shows what is not healthy, and `docker compose logs <service>` says why.

| What you see | What to do |
|---|---|
| Compose stops with `required variable ... is missing a value` | Fill it in in `.env` |
| Compose stops with `bind source path does not exist` | A folder in `files/` is missing, or `DOCKER_FILES_DIR` is wrong |
| `forge` or `forge-controller` cannot read a file of the GitHub App | Repeat the last command of step 2 |
| `forge-controller` cannot reach Docker | The group of the socket changed. Run `stat -c %g /var/run/docker.sock` again, change `DOCKER_GID` and run `docker compose up -d` |
| `firewall` is not healthy, and `forge-controller` waits for it, so no agent starts | Its log says why. Docker set to its nftables firewall does not work here |
| `firewall` asks for `XTABLES_LOCK` | Docker uses `iptables-legacy` here. Set `XTABLES_LOCK=/run/xtables.lock` in `.env` and run `docker compose up -d` |
| Agents cannot look up names after this machine got another DNS server | `docker compose restart firewall` |
