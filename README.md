<p align="center">
  <img src=".github/assets/grey-mother.png" alt="Grey-Mother poster: a samurai seated on a chair, holding a green katana" width="240">
</p>

<h1 align="center">Grey-Mother</h1>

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

Grey-Mother is an open-source software factory. You give it a ticket; AI agents plan the change,
write the code and review it, and you get pull requests to approve. When a change's risk is low,
the factory takes it the rest of the way: it deploys it to production, monitors it and reverts it
if something goes wrong. It runs on your own Kubernetes cluster, with your own model gateway and
your own GitHub App.

This repository is where you start. It holds the one Helm chart that installs the whole
factory, with its parts already connected to each other.

> **Status: early.** The parts are being built and connected, and the factory does not yet run
> a ticket from start to finish. See [What is not there yet](#-what-is-not-there-yet).

## ✨ Why Grey-Mother

- **The judge never did the work.** The agent that reviews a change is a separate run from the one
  that wrote it, so no agent approves its own work.
- **Only Forge writes.** Agents report to Forge; they never touch its data. Only Forge's state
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
    forge[Forge]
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

Where a person has to approve, the ticket waits in forge-ui until someone moves it on.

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
  agents; do not give them a provider key.
- **A GitHub App** installed on the repositories the agents may work on. The steps are in the
  [agent's README](https://github.com/Grey-Mother/agent#1-create-a-github-app). When a ruleset
  on your main branch requires a review, also
  [let the App merge](#letting-the-github-app-merge).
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

The admins sign in first and invite everyone else on the UI's People page, each with a role:
viewer, member, approver or admin. No email is sent: tell people the address yourself.

Another OpenID Connect provider works too: set `forge.auth.issuerUrl`.

### Letting the GitHub App merge

Forge merges a ticket's pull requests itself, as the GitHub App: when a person approves the
code review in the UI, or when the review agent approves an `R0` ticket. That approval lives in
forge, and GitHub never sees it. So when a ruleset on your main branch requires an approving
review, the merge fails and the ticket waits at a new code review with this error:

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
   A bypass covers every rule of its ruleset, so this is what makes forge's merge wait for
   green checks.
4. For a ticket whose merge already failed, approve its code review in the UI again. Forge
   merges the pull requests that are not merged yet.

With classic branch protection the same setting is **Allow specified actors to bypass required
pull requests**.

Know what this changes:

- **The approval in the UI is the review.** GitHub shows a merge by the App and no approving
  review; who approved is in forge, on the ticket.
- **An agent could merge its own pull request.** The agents' tokens come from the same App, so
  the bypass covers them too. What keeps a code agent from merging is then its instructions
  and its permission rules, not GitHub.
- **Approvers can merge.** Anyone you give the role approver or admin can approve a code review,
  and that merges.

Without the bypass a person approves each pull request on GitHub first, and then the code
review in the UI.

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
    defaultModel: claude-opus-5-5

# Shown after "Grey Mother_" on the UI's logo. Without it the logo reads "Grey Mother_forge".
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

## ⚙️ Configure

The chart's own values are few: the Kafka brokers, the sign-in, and the addresses that connect
the parts.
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
are given that address. So one namespace holds one Grey-Mother.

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

**Upgrading from 0.5.0 or older** turns sign-in on. Before `helm upgrade`:

1. Create the Google client and the Secret `forge-auth`, as in
   [Setting up sign-in](#setting-up-sign-in). Without the Secret the new forge does not start,
   while the new UI already needs it.
2. Add `forge.auth.publicUrl`, `forge.auth.clientId` and `forge.auth.adminEmails` to your values
   file. Without them Helm stops and names the missing one as `auth.…`.

After it, the admins sign in and invite everyone who used the UI before. Older tickets keep the
name that was typed then.

| grey-mother | forge | forge-ui | forge-controller | agent |
|---|---|---|---|---|
| 0.7.0 | 1.6.0 | 1.4.1 | 1.2.1 | 0.4.0 |
| 0.6.0 | 1.5.0 | 1.4.1 | 1.2.1 | 0.4.0 |
| 0.5.0 | 1.4.0 | 1.3.0 | 1.2.1 | 0.3.1 |
| 0.4.0 | 1.3.0 | 1.2.0 | 1.2.0 | 0.3.0 |
| 0.3.0 | 1.3.0 | 1.1.0 | 1.2.0 | 0.3.0 |
| 0.2.0 | 1.1.0 | | 1.2.0 | 0.2.0 |
| 0.1.0 | 1.1.0 | | 1.1.0 | 0.2.0 |

## 🚧 What is not there yet

The chart installs, forge, forge-ui and forge-controller start, and a ticket created in the UI
puts its run request on Kafka. From there on:

- **forge-controller does not read the run requests by default.** Version 1.2.0 can read them
  and create the Jobs, but its Kafka consumer is off unless you set
  `forge-controller.runner.stationConsumerEnabled`. Until then a request waits on the topic and
  no Job starts.
- **Deploy, monitor and revert are not built yet.** Forge already has a `deploy` station and gives
  every ticket a risk level from `R0` to `R3`, but nothing runs at that station yet.

## 📦 Releasing

For maintainers. A release of this chart is a set of component versions that were tested
together.

1. A release of forge, forge-ui, forge-controller or agent starts the **bump:components**
   workflow here, which opens a pull request. It raises the component's version and the chart's
   own in [chart/grey-mother/Chart.yaml](chart/grey-mother/Chart.yaml), updates `Chart.lock`, and
   adds the row to the [Versions](#-versions) table. Check it against the release notes it links,
   and merge it. If it is missing, start the workflow from the Actions tab, or run
   `scripts/bump-components.sh` and open it yourself. CI checks that the three agree.
2. After the merge, an admin starts the **release:tag** workflow from the Actions tab. It
   publishes the chart with the version in `Chart.yaml`, then creates the tag and the GitHub
   release. A version that is already released is refused.

## ⚖️ License

[Apache-2.0](LICENSE)
