<p align="center">
  <img src=".github/assets/grey-mother.png" alt="Forge poster: a samurai seated on a chair, holding a green katana" width="240">
</p>

<h1 align="center">Forge</h1>

<h3 align="center">🗡️ Give it a ticket. It ships to production.</h3>

<p align="center">An open-source software factory: AI agents plan, code and review the change.<br>When the risk is low, they deploy it, watch it and roll it back if it breaks. On your own Kubernetes cluster.</p>

<p align="center">
  <a href="https://github.com/Grey-Mother/grey-mother/actions/workflows/ci.yml"><img src="https://github.com/Grey-Mother/grey-mother/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="chart/grey-mother/Chart.yaml"><img src="https://img.shields.io/badge/dynamic/yaml?url=https%3A%2F%2Fraw.githubusercontent.com%2FGrey-Mother%2Fgrey-mother%2Fmain%2Fchart%2Fgrey-mother%2FChart.yaml&query=%24.version&label=chart&color=2b3cf5&logo=helm" alt="Chart version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Grey-Mother/grey-mother?color=2b3cf5" alt="License: Apache-2.0"></a>
  <img src="https://img.shields.io/badge/kubernetes-ready-326ce5?logo=kubernetes&logoColor=white" alt="Kubernetes">
  <img src="https://img.shields.io/badge/status-early-3ddc4a" alt="Status: early">
  <a href="https://github.com/Grey-Mother/grey-mother/commits/main"><img src="https://img.shields.io/github/last-commit/Grey-Mother/grey-mother?color=8a8a8a" alt="Last commit"></a>
</p>

---

Forge is an open-source software factory. You give it a ticket; AI agents plan the change,
write the code and review it, and you get pull requests to approve. When a change's risk is low,
the factory takes it the rest of the way: it deploys it to production, monitors it and reverts it
if something goes wrong. It runs on your own Kubernetes cluster, with your own model gateway and
your own GitHub App.

This repository is where you start. It holds the one Helm chart that installs the whole
factory, with its parts already connected to each other.

> **Status: early.** The factory takes a ticket from its plan to merged pull requests. It does not
> deploy the change yet. See [What is not there yet](#-what-is-not-there-yet).

## ✨ Why Forge

- **The judge never did the work.** The agent that reviews a change is a separate run from the one
  that wrote it, so no agent approves its own work.
- **Only the forge API writes.** Agents report to it; they never touch its data. Only its state
  machine moves a ticket, so every ticket's history is one place you can trust.
- **People step in at the checkpoints, not everywhere.** The ticket's risk decides where a person has
  to approve. Low-risk changes go straight through.
- **Yours, end to end.** It runs on your cluster, calls your model gateway with a budget you set,
  gives each run a short-lived GitHub token, and keeps the agent pods behind a NetworkPolicy.

## 🧩 The parts

| Part | What it does | Repository |
|---|---|---|
| **forge** | The API. Owns the tickets and the stations each one passes through (plan, build, review, deploy), and stores them in Postgres. Asks for a run by publishing a message to Kafka. | [Grey-Mother/forge](https://github.com/Grey-Mother/forge) |
| **forge-ui** | The web UI: a board of the tickets, where people create them, approve a plan and approve the code. It shows what forge serves and stores nothing of its own. | [Grey-Mother/forge-ui](https://github.com/Grey-Mother/forge-ui) |
| **forge-controller** | Takes the run requests from Kafka and starts a Kubernetes Job for each one. | [Grey-Mother/forge-controller](https://github.com/Grey-Mother/forge-controller) |
| **agent** | What runs inside the Job: one agent run (plan, build, review or deploy) with a short-lived GitHub token. It gets its input from forge and reports its result back to forge. | [Grey-Mother/agent](https://github.com/Grey-Mother/agent) |

Each part has its own repository, its own releases and its own Helm chart. The chart here
depends on those four charts and adds only what connects them.

## 🔁 How a ticket moves

```mermaid
flowchart LR
  dev([Developer]) --> ui
  subgraph cluster [Your Kubernetes cluster]
    ui[forge-ui]
    forge[forge API]
    ui --> forge
    pg[(Postgres)]
    kafka{{Kafka}}
    ctl[forge-controller]
    subgraph jobs [Kubernetes Job, one per run]
      job[agent<br/>plan · build · review · deploy]
    end
    forge --> pg
    forge -- station requested --> kafka --> ctl -- creates Job --> job
    job -- input · result --> forge
  end
  job -- branches · PRs --> gh[GitHub]
  job -- context --> mcp["MCP servers<br/>your organization's context"]
  job -. deploy · monitor · revert .-> argo[ArgoCD]
  job --> llm[LLM gateway]
  gh -. webhooks .-> forge
  classDef future stroke-dasharray: 4 4
  class argo future
```

<sub>Dashed: planned, not built yet.</sub>

1. A person creates a ticket in forge-ui, which sends it to forge.
2. Forge publishes a run request for the ticket's next station to Kafka.
3. forge-controller reads the request and starts a Job from the agent's Job template.
4. The agent in that Job asks forge for its input, does the work, and reports the result to forge.
5. Forge records the result and moves the ticket to its next station, which is step 2 again.

Where a person has to approve, the ticket waits in forge-ui until someone moves it on. The code can
also be approved on GitHub: see [Approving on GitHub](#approving-on-github).

After a build, forge waits for the checks (CI) of its pull requests before it asks for the review.
When one fails, the agent gets two more runs to fix it, and then a person decides
(`forge.checks.maxRounds`).

## 🎚️ You choose how much it does alone

Every ticket carries a risk level, from `R0` to `R3`. Forge reads it to decide where a person has to
approve. A ticket with no risk set is treated as `R3`.

```mermaid
flowchart LR
  T[Ticket] -- R1 · R2 · R3 --> P[Plan]
  T -- R0 --> B[Build]
  P -- R1 --> B
  P -- R2 · R3 --> G1{{Approve plan}} --> B
  B --> R[Review]
  R -- R0 --> D[Deploy]
  R -- R1 · R2 · R3 --> G2{{Approve code}} --> D
  D -.-> M[Monitor] -.-> X[Revert]
  classDef human fill:#fff4e6,stroke:#e8590c,color:#e8590c
  classDef future stroke-dasharray: 4 4
  class G1,G2 human
  class D,M,X future
```

| Risk | Plan | A person approves the plan | A person approves the code |
|---|---|---|---|
| `R0` | skipped | | |
| `R1` | ✅ | | 👤 |
| `R2`, `R3` | ✅ | 👤 | 👤 |

An `R0` ticket also waits for a person when its pull requests have no checks, or when their checks
still fail after the agent tried to fix them.

## 📋 What you need first

The chart installs none of these. Set them up before you install it.

- **A Kubernetes cluster** whose network plugin enforces NetworkPolicy. The agent pods are
  locked down with one.
- **Kafka**, reachable from the cluster, with the topic `forge.station.requested`. Forge does
  not create the topic and does not start without it.
- **Postgres**, with a database for forge. The database user must be allowed to create schemas
  and tables, because forge's migrations run with it.
- **An LLM gateway** that speaks the OpenAI API. The project is tested with
  [LiteLLM](https://github.com/BerriAI/litellm). Create a virtual key with a budget for the
  agents; do not give them a provider key. The gateway must offer `claude-opus-5-6`, and the key
  must allow it: forge's pipeline names that model, and it wins over `agent.llm.defaultModel`.
  Claude runs use the gateway's Anthropic Messages API when it has one. If your gateway refuses
  those requests, set `agent.llm.api` to `openai`.
- **A GitHub App** installed on the repositories the agents may work on. The steps are in the
  [agent's README](https://github.com/Grey-Mother/agent#1-create-a-github-app). It needs these
  repository permissions:

  | Permission | Access |
  |---|---|
  | Contents, Pull requests, Issues | Read and write |
  | Checks, Commit statuses, Actions | Read-only |
  | Workflows | Read and write, only if agents may change `.github/workflows/` |

  When a ruleset on your main branch requires a review, also
  [let the App merge](#letting-the-github-app-merge). To work in more than one GitHub
  organization, see [Several GitHub organizations](#several-github-organizations).
- **A Google OAuth client**, which people sign in with. The steps are
  [below](#setting-up-sign-in).

Everything installs into one namespace. Create it, and the four Secrets the parts read:

```bash
kubectl create namespace grey-mother

# forge: the connection string of its database
kubectl -n grey-mother create secret generic forge-postgres \
  --from-literal=DATABASE_URL='postgres://<user>:<password>@<host>:5432/<database>'

# forge: the secret of the Google OAuth client
kubectl -n grey-mother create secret generic forge-auth \
  --from-literal=client-secret='<client secret>'

# agent and forge: the GitHub App
kubectl -n grey-mother create secret generic github-app \
  --from-literal=app-id=123456 \
  --from-literal=org=my-org \
  --from-file=private-key.pem=./my-app.private-key.pem

# agent: the gateway key
kubectl -n grey-mother create secret generic litellm-agent-key \
  --from-literal=LLM_API_KEY=sk-...
```

### Setting up sign-in

People sign in with their work Google account, and only those you invited get in.

> **Sign-in comes with version 0.6.0.** Version 0.5.0 and older ignore `forge.auth` and let
> anyone who reaches the UI act as anyone: do not open them outside the cluster without a sign-in
> of your own in front.

You set it up once:

1. In the [Google Cloud console](https://console.cloud.google.com/auth/overview), in a project of
   your company's organization, set up the consent screen with the audience **Internal**, so only
   your company's accounts can sign in.
2. Under **Clients**, create a client of type **Web application**. Give it one redirect URI: the
   address people will open the UI at, followed by `/api/v1/auth/callback`. For example
   `https://grey-mother.example.com/api/v1/auth/callback`.
3. Put the client's secret into the Secret `forge-auth` above, and the rest into `forge.auth` in
   your values file: the address, the client's ID and the emails of the first admins.

The admins sign in first and invite everyone else on the UI's Members page, each with a role:
viewer, member, approver or admin. No email is sent: tell people the address yourself.

Another OpenID Connect provider works too: set `forge.auth.issuerUrl`.

### Letting the GitHub App merge

Forge merges a ticket's pull requests itself, as the GitHub App: when a person approves the
code review, in the UI or [on GitHub](#approving-on-github), or when the review agent approves an
`R0` ticket. GitHub never sees an approval given in the UI or by the agent. So when a ruleset on
your main branch requires an approving review, that merge fails and the ticket waits at a new code
review with this error:

```
Repository rule violations found: At least 1 approving review is required by reviewers with write access.
```

The App cannot approve these pull requests, because it opened them and GitHub lets nobody
approve their own. Let it pass the rule instead. An admin does this once, for every repository
the agents may change:

1. Open the ruleset that requires the review: repository (or organization) Settings → Rules →
   Rulesets.
2. Under **Bypass list**, add your GitHub App and set it to **For pull requests only**. The App
   can then merge a pull request without a review, and still cannot push to the branch.
3. Keep required status checks in a ruleset of their own, without the App on its bypass list.
   Forge itself merges nothing while a check fails or still runs, required or not. But a bypass
   covers every rule of its ruleset, and the agents' tokens come from the same App: this is what
   makes GitHub refuse a merge an agent tries on failed checks.
4. For a ticket whose merge already failed, approve its code review in the UI again. Forge
   merges the pull requests that are not merged yet.

With classic branch protection the same setting is **Allow specified actors to bypass required
pull requests**.

Know what this changes:

- **An approval in the UI is the review.** GitHub then shows a merge by the App and no approving
  review; who approved is in forge, on the ticket.
- **An agent could merge its own pull request.** The agents' tokens come from the same App, so
  the bypass covers them too. What keeps a code agent from merging is then its instructions
  and its permission rules, not GitHub.
- **Approvers can merge.** Anyone you give the role approver or admin can approve a code review,
  and that merges.

Without the bypass, approve the pull requests on GitHub instead of in the UI. An `R0` ticket then
waits for a person too.

### Approving on GitHub

While a ticket waits for its code review, forge reads the reviews of its pull requests about once a
minute. It needs no webhook.

- **Approve** the last commit of every pull request, and forge merges them once their checks pass.
- **Request changes** on one, and the agent gets a run to make them.
- **Merge** them yourself, and the ticket is done.

**This needs no account in forge.** Anyone who can push to a repository can approve a ticket's merge
into it, whatever their role in forge. So give push access only to people who may approve.

## 🚀 Install

Write a values file with what is yours:

```yaml
# values.yaml
global:
  kafka:
    brokers: [kafka.kafka.svc:9092]

# Who can sign in, and where. See "Setting up sign-in".
forge:
  auth:
    publicUrl: https://grey-mother.example.com
    clientId: 1234567890-abc.apps.googleusercontent.com
    adminEmails: [you@example.com]

agent:
  llm:
    baseUrl: http://litellm.litellm.svc:4000/v1
    defaultModel: claude-opus-5-6

# Whose Forge this is. It is written into the page's company meta tag; the UI does not show it
# today.
forge-ui:
  companyName: acme
  # Opens the UI at publicUrl. The annotations are ingress-nginx's; see "Opening the UI outside
  # the cluster" for what another ingress controller must do.
  ingress:
    enabled: true
    host: grey-mother.example.com
    className: nginx
    tls:
      - hosts: [grey-mother.example.com]
        secretName: grey-mother-tls
    annotations:
      nginx.ingress.kubernetes.io/proxy-body-size: 10m
      nginx.ingress.kubernetes.io/proxy-read-timeout: '130'
```

To try it without an Ingress, leave `forge-ui.ingress` out, set `publicUrl` to
`http://localhost:8080` and give the Google client the redirect URI
`http://localhost:8080/api/v1/auth/callback`.

Then install the chart:

```bash
helm install grey-mother oci://ghcr.io/grey-mother/charts/grey-mother \
  --namespace grey-mother -f values.yaml
```

Forge's database migrations run first, as a Job; the install stops if they fail. After that the
chart's notes tell you how to check that forge, forge-ui and forge-controller started.

Then open the UI at the address you set as `publicUrl`, and sign in as one of the admins. Without
an Ingress, forward the port first:

```bash
kubectl -n grey-mother port-forward service/forge-ui 8080
```

If your gateway is not LiteLLM in the namespace `litellm`, also set `agent.networkPolicy.llm`,
so the agent pods may reach it.

### On one machine, without Kubernetes

For a homelab, Forge also runs on one Linux machine with Docker Compose: no Kubernetes, no Kafka, and
a Claude plan is enough to pay for the agents. Download `forge-homelab-X.Y.Z.tar.gz` from the
[latest release](https://github.com/Grey-Mother/grey-mother/releases/latest) and follow the
[guide](homelab/README.md). Read its part about security first: sign-in is off until you turn it on.

## ⚙️ Configure

The chart's own values are few: the Kafka brokers, the sign-in, the GitHub organizations, Claude
plans, and what connects the parts.
They are in [chart/grey-mother/values.yaml](chart/grey-mother/values.yaml).

Everything else is a setting of one part. Put it under that part's name in your values file:

```yaml
forge:
  replicaCount: 2

forge-controller:
  runner:
    maxWorkers: 20

agent:
  run:
    timeoutSeconds: 3600
```

The settings of each part are described in its own values file:
[forge](https://github.com/Grey-Mother/forge/blob/main/chart/forge/values.yaml),
[forge-ui](https://github.com/Grey-Mother/forge-ui/blob/main/chart/forge-ui/values.yaml),
[forge-controller](https://github.com/Grey-Mother/forge-controller/blob/main/chart/forge-controller/values.yaml),
[agent](https://github.com/Grey-Mother/agent/blob/main/chart/agent/values.yaml).

The chart names forge's Service `forge`, whatever you call the release, because the other parts
are given that address. So one namespace holds one Forge install.

### Several GitHub organizations

One install can work in several GitHub organizations, each with its own GitHub App. A ticket belongs
to one of them, and its runs get only that organization's App. With one organization, skip this.

1. Create a GitHub App in each organization, with the permissions [above](#-what-you-need-first),
   and a Secret for each, named `github-app-<login>` with the login in lower case. They take the
   place of the Secret `github-app`, and forge does not start while one is missing:

   ```bash
   kubectl -n grey-mother create secret generic github-app-acme \
     --from-literal=app-id=123456 \
     --from-literal=org=acme \
     --from-file=private-key.pem=./acme-app.private-key.pem
   ```

2. List the organizations, and name the one of a ticket that names none:

   ```yaml
   global:
     github:
       organizations: [acme, acme-labs]

   forge:
     github:
       defaultOrganization: acme
   ```

   When you add organizations to an install that has tickets, the default must be the one those
   tickets already belong to. Forge writes it on every ticket that has none, and only SQL can undo
   that.

Docs, skills and MCP servers of one organization go under `agent.organizations`: see the
[agent's README](https://github.com/Grey-Mother/agent#several-github-organizations).

### Spending limits

Both are in US dollars, and off until you set them:

```yaml
forge:
  budget:
    monthlyUsd: 500
    ticketCapUsd: 20
```

- **`monthlyUsd`**: once the month's runs have cost this much, new runs wait until the next month
  (UTC) or a higher limit.
- **`ticketCapUsd`**: once a ticket has cost this much, it waits in the UI for an approver, who
  gives it one more such amount or rejects it.

A run's cost is known only when it ends, so both can be passed by the runs already going. Keep a
budget on the gateway key too.

### People's own Claude plans

People can save the token of their own Claude plan on the UI's Settings page. The runs of the
tickets they create then use that plan in place of the LLM gateway, and count towards no spending
limit. It is off until you give forge a key to encrypt the tokens with:

```bash
kubectl -n grey-mother create secret generic forge-ai-credentials \
  --from-literal=ai-credentials-key="$(openssl rand -hex 32)"
```

```yaml
forge:
  aiCredentials:
    keySecret:
      name: forge-ai-credentials
  networkPolicy:
    enabled: true
```

- **Turn the NetworkPolicy on with it**, as above: an agent pod gets the token from a route that asks
  for no sign-in.
- **Keep the key.** With another one, everyone has to save their token again.
- **Know the risk.** A command the model runs can still find the token of its run's plan: see the
  agent's [security notes](https://github.com/Grey-Mother/agent/blob/main/docs/security.md).

### Working from an AI client

Claude Code, Cursor and other MCP clients can read the board, create tickets and decide gates. The
UI's Settings page shows each person the setup for their client. Claude Code signs in with the
browser, where the person picks what it may do. For a client that cannot sign in by itself, they
create a personal token on the same page. The address is `publicUrl` followed by `/mcp`, and needs
no setting of its own.

### Posting to Slack

Forge can post every ticket whose pull requests are all merged to one Slack channel: its title, its
risk and links to the pull requests. It is off until you set a channel.

1. Create a [Slack app](https://api.slack.com/apps) with the bot scope `chat:write`, install it to
   your workspace, and invite it to the channel with `/invite @your-app`.
2. Save its bot token (`xoxb-...`) in a file, with no line break at the end, and create the Secret
   from it. Forge does not start with a channel while the Secret is missing:

   ```bash
   kubectl -n grey-mother create secret generic forge-slack \
     --from-file=bot-token=./slack-bot-token
   ```

3. Set the channel, by its name without the `#` or by its ID:

   ```yaml
   forge:
     slack:
       channel: deploys
   ```

When Slack refuses a post, the ticket is still done, and its Deploy step in the UI shows why.

### Opening the UI outside the cluster

Until you turn its Ingress on, the UI is reached only inside the cluster or with
`kubectl port-forward`. Turn the Ingress on (`forge-ui.ingress`, as in [Install](#-install)) with
TLS, and set `forge.auth.publicUrl` to its address: people can sign in only there. Do this only
with a version that [has sign-in](#setting-up-sign-in). What your ingress controller must do is in
[forge-ui's README](https://github.com/Grey-Mother/forge-ui#opening-the-ui-with-the-ingress); in
this chart its settings go under `forge-ui:`.

Forge's own NetworkPolicy (`forge.networkPolicy.enabled`) is off by default. Turn it on: the
agents' routes ask for no sign-in, so only the network keeps other pods away from them. The
chart already lets the forge-ui pods of the namespace through.

## 🔖 Versions

A version of this chart names one version of each part, so it is a set of versions that belong
together. Upgrade the factory by upgrading this chart, not the parts one by one.

**Upgrading from 0.8.0 or older** changes the model of new tickets from `claude-opus-5-5` to
`claude-opus-5-6`. Before `helm upgrade`, add the new model to your gateway and allow it for the key
in the Secret `litellm-agent-key`. Without it the runs of new tickets fail. Keep the old model until
the tickets you already have are done: a ticket stays on the model it was created with.

**Upgrading from 0.6.0 or older** needs more of the GitHub App, and starts agents. Before
`helm upgrade`:

1. Give your GitHub App the repository permissions **Checks**, **Commit statuses** and **Actions**,
   each Read-only, and accept them on the App's installation. Without them every build run fails,
   because GitHub refuses a token that asks for a permission the App lacks, and forge cannot read
   the checks of a pull request.
2. forge-controller now starts agent Jobs by default, which spend money on your gateway. Check that
   the Secret `litellm-agent-key` holds a key with a budget. To upgrade without running agents, set
   `forge-controller.runner.stationConsumerEnabled` to `false`.
3. If agents already run, wait until no agent Job is active.
4. Empty forge's database. **This deletes every ticket, run and person in it.** The new forge cannot
   upgrade a database of 0.6.0 or older: its migration Job fails and Helm stops. Stop forge first,
   and then run this on forge's database as its owner or a superuser, with the user of
   `DATABASE_URL` as `<app_user>`:

   ```bash
   kubectl -n grey-mother scale deployment/forge deployment/forge-controller --replicas=0
   ```

   ```sql
   DROP SCHEMA public CASCADE;
   CREATE SCHEMA public AUTHORIZATION <app_user>;
   DROP SCHEMA IF EXISTS drizzle CASCADE;
   ```

   To keep the data, upgrade the database to forge 1.7.0 first, with the
   [steps in its README](https://github.com/Grey-Mother/forge/blob/v1.7.0/README.md#database-and-migrations).

After it, check that forge and forge-controller are back at their replicas.

**Upgrading from 0.5.0 or older** also turns sign-in on. Before `helm upgrade`:

1. Create the Google client and the Secret `forge-auth`, as in
   [Setting up sign-in](#setting-up-sign-in). Without the Secret the new forge does not start,
   while the new UI already needs it.
2. Add `forge.auth.publicUrl`, `forge.auth.clientId` and `forge.auth.adminEmails` to your values
   file. Without them Helm stops and names the missing one as `auth.…`.

After it, the admins sign in and invite everyone who used the UI before.

| grey-mother | forge | forge-ui | forge-controller | agent |
|---|---|---|---|---|
| 0.18.0 | 1.17.0 | 1.12.0 | 1.6.0 | 0.9.0 |
| 0.17.0 | 1.16.1 | 1.12.0 | 1.5.0 | 0.8.2 |
| 0.16.0 | 1.16.0 | 1.11.1 | 1.4.0 | 0.8.1 |
| 0.15.0 | 1.15.0 | 1.11.0 | 1.4.0 | 0.8.0 |
| 0.14.0 | 1.14.0 | 1.11.0 | 1.4.0 | 0.8.0 |
| 0.13.0 | 1.13.0 | 1.10.0 | 1.4.0 | 0.8.0 |
| 0.12.0 | 1.12.0 | 1.9.0 | 1.4.0 | 0.8.0 |
| 0.11.0 | 1.11.0 | 1.8.0 | 1.4.0 | 0.7.0 |
| 0.10.0 | 1.10.0 | 1.7.0 | 1.4.0 | 0.6.0 |
| 0.9.0 | 1.9.1 | 1.6.0 | 1.3.0 | 0.5.1 |
| 0.8.0 | 1.9.0 | 1.6.0 | 1.3.0 | 0.5.0 |
| 0.7.0 | 1.8.0 | 1.5.0 | 1.3.0 | 0.5.0 |
| 0.6.0 | 1.5.0 | 1.4.1 | 1.2.1 | 0.4.0 |
| 0.5.0 | 1.4.0 | 1.3.0 | 1.2.1 | 0.3.1 |
| 0.4.0 | 1.3.0 | 1.2.0 | 1.2.0 | 0.3.0 |
| 0.3.0 | 1.3.0 | 1.1.0 | 1.2.0 | 0.3.0 |
| 0.2.0 | 1.1.0 | | 1.2.0 | 0.2.0 |
| 0.1.0 | 1.1.0 | | 1.1.0 | 0.2.0 |

## 🚧 What is not there yet

- **Deploy, monitor and revert are not built yet.** Forge already has a `deploy` station, but all it does
  there is [tell a Slack channel](#posting-to-slack) that the ticket's pull requests are merged, when
  you set one. Then the ticket is done.

## 📦 Releasing

For maintainers. A release of this chart is a set of component versions that were tested
together.

1. A release of forge, forge-ui, forge-controller or agent starts the **bump:components**
   workflow here, which opens a pull request. It raises the component's version and the chart's
   own in [chart/grey-mother/Chart.yaml](chart/grey-mother/Chart.yaml), updates `Chart.lock`, and
   adds the row to the [Versions](#-versions) table. Check it against the release notes it links,
   and merge it. If it is missing, start the workflow from the Actions tab, or run
   `scripts/bump-components.sh` and open it yourself. CI checks that the three agree.
2. After the merge, an admin starts the **release:tag** workflow from the Actions tab. It first runs
   the end-to-end test of the [homelab bundle](homelab/README.md), which takes a ticket from plan to
   merge with these versions; when that fails, nothing is released. Then it publishes the chart with
   the version in `Chart.yaml`, and creates the tag and the GitHub release with the bundle attached.
   A version that is already released is refused.

The test, `tests/homelab/run.sh`, also runs for every pull request, and every night on the
components' main branches.

## ⚖️ License

[Apache-2.0](LICENSE)
