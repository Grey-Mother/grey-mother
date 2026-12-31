#!/bin/sh
# Keeps the agents off your network and off this machine. They may reach forge and LiteLLM, this
# machine's DNS servers, and public addresses over HTTPS.
#   firewall.sh        applies the rules every few seconds, so they come back after a firewall reload
#   firewall.sh check  succeeds when they are in place since this boot
# Runs as the "firewall" service of compose.yaml, in this machine's own network.
set -eu

BRIDGE=forge-agents
CHAIN=FORGE-AGENTS
HOST_CHAIN=FORGE-AGENTS-HOST
# The private ranges the agent's Helm chart keeps its pods away from.
PRIVATE_RANGES='10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10'
# Holds the ID of the boot the rules were applied in. Rules are gone after a reboot and this file is
# not, so the controller compares the two, before it starts and while it runs.
MARKER=/run/forge-firewall/boot-id
BOOT_ID=/proc/sys/kernel/random/boot_id
LOCK=/run/xtables.lock
INTERVAL_SECONDS=10

log() {
  echo "$*" >&2
}

is_applied() {
  [ -f "$MARKER" ] && [ "$(cat "$MARKER")" = "$(cat "$BOOT_ID")" ]
}

# Loopback entries are left out: they are a resolver on this machine, which Docker asks itself.
dns_servers() {
  cat /host/resolv.conf /host/systemd-resolve/resolv.conf 2>/dev/null |
    awk '$1 == "nameserver" && $2 ~ /^[0-9.]+$/ && $2 !~ /^127\./ && !seen[$2]++ { print $2 }'
}

# move_first VARIANT CHAIN TARGET: the lines that put the jump to TARGET first in CHAIN.
move_first() {
  jump="-i $BRIDGE -j $3"
  # shellcheck disable=SC2086 # several arguments
  if "$1" -w -C "$2" $jump 2>/dev/null; then
    echo "-D $2 $jump"
  fi
  echo "-I $2 1 $jump"
}

# RETURN hands the traffic back to Docker's rules and yours; it does not accept it here.
rules() {
  echo '*filter'
  # Naming a chain here also empties it.
  echo ":$CHAIN - [0:0]"
  echo ":$HOST_CHAIN - [0:0]"

  echo "-A $CHAIN -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN"
  echo "-A $CHAIN -o $BRIDGE -j RETURN"
  for server in $(dns_servers); do
    echo "-A $CHAIN -d $server -p udp --dport 53 -j RETURN"
    echo "-A $CHAIN -d $server -p tcp --dport 53 -j RETURN"
  done
  for range in $PRIVATE_RANGES; do
    echo "-A $CHAIN -d $range -j REJECT"
  done
  echo "-A $CHAIN -p tcp --dport 443 -j RETURN"
  echo "-A $CHAIN -j REJECT"

  echo "-A $HOST_CHAIN -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN"
  echo "-A $HOST_CHAIN -j REJECT"

  move_first "$1" DOCKER-USER "$CHAIN"
  move_first "$1" INPUT "$HOST_CHAIN"
  echo COMMIT
}

# Docker writes its rules with one of the two variants of iptables, and calls DOCKER-USER first.
# Each restore is one transaction, so no traffic passes while the rules are replaced.
apply() {
  found=false
  refusals=
  for variant in iptables-nft iptables-legacy; do
    if ! refusal="$("$variant" -w -S DOCKER-USER 2>&1 > /dev/null)"; then
      refusals="$refusals $variant: $refusal"
      continue
    fi
    # This variant rewrites the whole table. Without this machine's lock, Docker and this script could
    # undo each other's changes.
    if [ "$variant" = iptables-legacy ] && [ ! -f "$LOCK" ]; then
      log "No agent will start: Docker uses iptables-legacy here. Set XTABLES_LOCK=$LOCK in .env"
      return 1
    fi
    rules "$variant" | "$variant-restore" -w --noflush || return 1
    found=true
  done
  if [ "$found" = false ]; then
    log 'No agent will start: neither iptables-nft nor iptables-legacy has the chain DOCKER-USER.'
    log 'Docker must run on this machine with its iptables firewall, not with the nftables one.'
    log "They said:$refusals"
    return 1
  fi
}

if [ "${1:-}" = check ]; then
  is_applied
  exit
fi

rm -f "$MARKER"
trap 'rm -f "$MARKER"; exit 0' TERM INT

while true; do
  if apply; then
    if ! is_applied; then
      cat "$BOOT_ID" > "$MARKER"
      servers="$(dns_servers | tr '\n' ' ')"
      log "The rules are in place. DNS servers agents may ask directly: ${servers:-none}"
    fi
  else
    rm -f "$MARKER"
    log "The rules could not be applied. Trying again in $INTERVAL_SECONDS seconds."
  fi
  sleep "$INTERVAL_SECONDS" &
  wait $!
done
