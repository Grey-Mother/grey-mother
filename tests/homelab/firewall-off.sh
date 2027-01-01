#!/usr/bin/env bash
# Stops the firewall and takes its rules off this machine: for firewall-check.sh, which first shows
# what agents reach without them, and for the cleanup of run.sh. Run in the folder of the bundle.
set -euo pipefail

docker compose stop firewall
# shellcheck disable=SC2016 # the container's shell fills it in
docker compose run --rm --no-deps -T firewall sh -c '
  set -e
  for variant in iptables-nft iptables-legacy; do
    # Docker uses one of the two; the other one has nothing to remove.
    "$variant" -w -S DOCKER-USER > /dev/null 2>&1 || continue
    "$variant" -w -D DOCKER-USER -i forge-agents -j FORGE-AGENTS
    "$variant" -w -D INPUT -i forge-agents -j FORGE-AGENTS-HOST
    for chain in FORGE-AGENTS FORGE-AGENTS-HOST; do
      "$variant" -w -F "$chain"
      "$variant" -w -X "$chain"
    done
  done'
