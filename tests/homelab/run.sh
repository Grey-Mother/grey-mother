#!/usr/bin/env bash
# The end-to-end test of the homelab bundle: makes the bundle, installs it as its guide says, and
# takes a ticket from plan to merge. GitHub and the model are fakes that answer under the real names.
#   tests/homelab/run.sh [--images chart|main]
#     chart  the versions in Chart.yaml (default)
#     main   what the components have on their main branches
# Needs Linux, Docker with Compose, helm, node, jq, openssl, python3, git, and sudo without a password.
set -euo pipefail

usage() {
  echo "Usage: $0 [--images chart|main]" >&2
  exit 1
}

images=chart
if [ $# -gt 0 ]; then
  if [ $# -ne 2 ] || [ "$1" != --images ]; then usage; fi
  images="$2"
fi
case "$images" in
  chart | main) ;;
  *) usage ;;
esac

tests="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$tests/../.." && pwd)"

step() {
  echo "==> $*"
}

fail() {
  echo "Failed: $*" >&2
  exit 1
}

# The bundle has fixed names, and the cleanup below deletes its data.
containers="$(docker ps -aq --filter label=com.docker.compose.project=forge-homelab)"
volumes="$(docker volume ls -q --filter label=com.docker.compose.project=forge-homelab)"
if [ -n "$containers$volumes" ]; then
  fail 'this machine already has a Forge homelab, and the test would delete it'
fi

work="$(mktemp -d)"
bundle="$work/forge"
logs="$work/logs"
mkdir "$bundle" "$logs"
# The images this script builds, which the cleanup removes.
built=()
firewall_image=

save_logs() {
  docker compose ps --all > "$logs/containers.txt" 2>&1
  for service in $(docker compose config --services); do
    docker compose logs --no-color --no-log-prefix --timestamps "$service" > "$logs/$service.log" 2>&1
  done
}

show_logs() {
  for file in "$logs"/*; do
    echo "---- $(basename "$file")"
    cat "$file"
  done
}

remove_homelab() {
  # First, as it would start another agent.
  docker compose stop forge-controller
  docker ps -aq --filter label=forge.owner=forge | xargs -r docker rm --force > /dev/null
  docker volume ls -q --filter label=forge.owner=forge | xargs -r docker volume rm > /dev/null
  if [ -n "$firewall_image" ]; then "$tests/firewall-off.sh"; fi
  # The images of the fakes have no name of their own, so "local" takes them too.
  docker compose down --volumes --remove-orphans --rmi local
}

# Always: keeps the logs, shows them after a failure, and removes everything the test started.
finish() {
  local status=$?
  trap - EXIT
  set +e
  cd "$bundle" || exit 1
  if [ -f .env ]; then save_logs; fi
  if [ "$status" -ne 0 ]; then show_logs; fi
  step 'Calls the fakes do not know'
  cat "$logs"/github.log "$logs"/model.log 2>/dev/null | grep '"unknown":true' || echo none
  if [ -f .env ]; then remove_homelab; fi
  if [ "${#built[@]}" -gt 0 ]; then docker image rm --force "${built[@]}" > /dev/null; fi
  # With sudo, as the GitHub App's folder belongs to user 1000.
  sudo rm -rf "$work"
  exit "$status"
}
trap finish EXIT

# ---- The images and the Job template under test ----

step 'Making the bundle'
archive="$("$root/scripts/homelab-bundle.sh" "$work")"
tar -xzf "$archive" -C "$bundle" --strip-components=1
cd "$bundle"

if [ "$images" = main ]; then
  for component in forge agent; do
    git clone --quiet --depth 1 --branch main "https://github.com/Grey-Mother/$component.git" "$work/$component-main"
  done
  cp "$work/forge-main/chart/forge/pipeline.yaml" pipeline.yaml
  agent_chart="$work/agent-main/chart/agent"
else
  version="$(sed -n 's|.*/agent/tags:v||p' compose.yaml)"
  helm pull oci://ghcr.io/grey-mother/charts/agent --version "$version" --untar --untardir "$work/charts"
  agent_chart="$work/charts/agent"
fi

helm template agent "$agent_chart" --show-only templates/job-template.yaml > "$work/job-required.yaml"
helm template agent "$agent_chart" --show-only templates/job-template.yaml \
  --set 'github.organizations={acme}' --set github.apiUrl=https://api.github.com \
  --set llm.modelOptions.example=true > "$work/job-allowed.yaml"

# ---- The settings: step 3 of the guide, before step 2 to see what a missing folder does ----

# setting NAME VALUE: fills in a line of .env, as a person would, so .env.example must have it.
setting() {
  grep -qE "^(# )?$1=" .env || fail ".env.example has no $1"
  sed -i -E "s|^(# )?$1=.*|$1=$2|" .env
}

# value FILTER: a value of the settings Compose ends up with.
value() {
  docker compose config --format json | jq -r "$1"
}

# holds FILTER: whether the filter is true for them.
holds() {
  docker compose config --format json | jq -e "$1" > /dev/null
}

step 'Writing the settings'
export E2E_REPOSITORY=forge-e2e/hello
export E2E_APP_ID=123456
owner="${E2E_REPOSITORY%/*}"
cp .env.example .env
chmod 600 .env
setting GITHUB_ORG "$owner"
for name in POSTGRES_PASSWORD CONTROLLER_TOKEN AI_CREDENTIALS_KEY; do
  setting "$name" "$(openssl rand -hex 32)"
done
setting DOCKER_FILES_DIR "$bundle/files"
setting DOCKER_GID "$(stat -c %g /var/run/docker.sock)"

step 'Checking the settings'
if docker compose --env-file /dev/null config > /dev/null 2>&1; then
  fail 'Compose accepts an empty .env'
fi
for name in GITHUB_ORG POSTGRES_PASSWORD CONTROLLER_TOKEN AI_CREDENTIALS_KEY DOCKER_FILES_DIR DOCKER_GID; do
  sed "s|^$name=.*|$name=|" .env > "$work/incomplete.env"
  if output="$(docker compose --env-file "$work/incomplete.env" config 2>&1)"; then
    fail "Compose accepts a .env without $name"
  fi
  grep -q "$name" <<< "$output" || fail "Compose does not name the missing $name: $output"
done

while read -r model; do
  grep -qx "  - model_name: $model" litellm/config.yaml || fail "litellm/config.yaml has no $model, which pipeline.yaml names"
done < <(awk '$1 == "model:" { print $2 }' pipeline.yaml | sort -u)

holds '.networks.backend.name < .networks.agents.name' || fail 'forge goes out through the network the firewall holds'
holds '.services | has("litellm") | not' || fail 'LiteLLM is there without its profile'
docker compose --profile litellm config --services | grep -x litellm > /dev/null || fail 'LiteLLM is not there with its profile'
docker compose --profile litellm config --format json | jq -e '.services.litellm.networks | keys == ["agents"]' > /dev/null ||
  fail "LiteLLM is in another network than the agents', where the firewall does not hold for it"
holds '.services.firewall.volumes[] | select(.target == "/run/xtables.lock") | .source == "/dev/null" and .bind.create_host_path != true' ||
  fail 'the firewall mounts a lock nobody asked for, or lets Docker create it as a folder'
holds '.services.forge.environment | .LLM_BASE_URL == "" and .RUN_REQUESTED_TIMEOUT == "86400000"' ||
  fail 'forge does not get an empty LLM_BASE_URL and a RUN_REQUESTED_TIMEOUT of 24 hours'
holds '.services["forge-controller"].environment | has("RUN_POLL_INTERVAL_MS") | not' ||
  fail 'the controller gets a RUN_POLL_INTERVAL_MS'

# The override the guide shows, which is the only YAML in it.
awk '/^ *```yaml$/ { inside = 1; next } /^ *```$/ { inside = 0 } inside' README.md |
  sed 's/^   //' > "$work/organizations.yaml"
GITHUB_ORG=acme DOCKER_GITHUB_ORGANIZATIONS=acme,acme-labs \
  docker compose -f compose.yaml -f "$work/organizations.yaml" config --format json |
  jq -e --arg files "$bundle/files" '
    [.services.forge.volumes[] | select(.target | startswith("/etc/forge/github/")) | [.source, .target]] | sort == [
      [$files + "/github-app-acme", "/etc/forge/github/acme"],
      [$files + "/github-app-acme-labs", "/etc/forge/github/acme-labs"]
    ]' > /dev/null || fail 'with two organizations, forge does not get the folder of each under its name'

if output="$(docker compose create forge 2>&1)"; then
  fail 'Compose goes on without the folder of the GitHub App'
fi
grep -q 'bind source path does not exist' <<< "$output" || fail "Compose stopped, but not for the missing folder: $output"
if [ -e files/github-app ]; then fail 'Compose made an empty folder for the GitHub App'; fi
docker compose down --volumes

# ---- The GitHub App: step 2 of the guide ----

step 'Making the GitHub App and the certificates'
mkdir -p files/github-app "$work/fakes" "$work/authority"
echo "$E2E_APP_ID" > files/github-app/app-id
echo "$owner" > files/github-app/org
# In the format GitHub's own keys have.
openssl genrsa -traditional -out files/github-app/private-key.pem 2048
openssl rsa -in files/github-app/private-key.pem -pubout -out "$work/fakes/app.pub"
chmod 600 files/github-app/*
chmod 700 files/github-app
sudo chown -R 1000:1000 files/github-app

openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=Forge end-to-end test' \
  -addext 'keyUsage=critical,keyCertSign' -keyout "$work/authority.key" -out "$work/authority/ca.crt"
openssl req -newkey rsa:2048 -nodes -subj /CN=github.com -keyout "$work/fakes/server.key" -out "$work/server.csr"
echo 'subjectAltName=DNS:github.com,DNS:api.github.com,DNS:api.anthropic.com' > "$work/names.txt"
openssl x509 -req -in "$work/server.csr" -days 2 -CA "$work/authority/ca.crt" -CAkey "$work/authority.key" \
  -CAcreateserial -extfile "$work/names.txt" -out "$work/fakes/server.crt"
# The fakes run as user 1000, whoever runs this script.
chmod 644 "$work"/fakes/* "$work/authority/ca.crt"

# ---- The scenarios ----

if [ "$images" = main ]; then
  # The agent publishes no image of its main branch.
  agent_image=forge-homelab-e2e-agent-main
  docker build --tag "$agent_image" "$work/agent-main"
  built+=("$agent_image")
  FORGE_IMAGE=ghcr.io/grey-mother/forge/main:main
  FORGE_UI_IMAGE=ghcr.io/grey-mother/forge-ui/main:main
  FORGE_CONTROLLER_IMAGE=ghcr.io/grey-mother/forge-controller/main:main
else
  agent_image="$(value '.services["forge-controller"].environment.AGENT_IMAGE')"
  FORGE_IMAGE="$(value .services.forge.image)"
  FORGE_UI_IMAGE="$(value '.services["forge-ui"].image')"
  FORGE_CONTROLLER_IMAGE="$(value '.services["forge-controller"].image')"
fi
export FORGE_IMAGE FORGE_UI_IMAGE FORGE_CONTROLLER_IMAGE
export E2E_AGENT_IMAGE=forge-homelab-e2e-agent:test
export E2E_TESTS="$tests" E2E_WORK="$work" E2E_LOGS="$logs"
export E2E_PLAN_TOKEN=sk-ant-oat01-made-up-for-the-end-to-end-test
export E2E_API_KEY=sk-ant-api03-made-up-for-the-end-to-end-test
export COMPOSE_FILE="compose.yaml:$tests/compose.e2e.yaml"

step "Starting $FORGE_IMAGE, $FORGE_UI_IMAGE, $FORGE_CONTROLLER_IMAGE and $agent_image"
docker build --tag "$E2E_AGENT_IMAGE" --build-arg AGENT_IMAGE="$agent_image" --file "$tests/agent.Dockerfile" "$work/authority"
built+=("$E2E_AGENT_IMAGE")
docker compose build
firewall_image="$(value .services.firewall.image)"
built+=("$firewall_image")
docker compose up -d

step 'Checking the firewall'
"$tests/firewall-check.sh"

step 'Scenario 1: a ticket from plan to merge, on a Claude plan alone'
node "$tests/scenario.mjs" plan

step 'Scenario 2: a plan with an API key'
setting LLM_BASE_URL https://api.anthropic.com/v1
setting LLM_API_KEY "$E2E_API_KEY"
docker compose up -d
node "$tests/scenario.mjs" api-key

step 'Passed'
