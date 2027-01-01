#!/usr/bin/env bash
# Shows that an agent reaches neither the local network nor this machine, but does reach forge and
# public HTTPS. Docker keeps its own networks apart anyway, so a second container would prove
# nothing: this makes a small network with one host outside Docker, in a network namespace.
# run.sh runs it in the folder of a started bundle. Needs sudo, for the namespace.
set -euo pipefail

LAN=forge-e2e-lan
LAN_GATEWAY=10.99.0.1
LAN_HOST=10.99.0.2
LAN_PREFIX=24
# The one port agents may use on public addresses, so only the address can be why this is refused.
LAN_PORT=443
LAN_URL="http://$LAN_HOST:$LAN_PORT/"
MACHINE_PORT=8099
PUBLIC_URL=https://example.com/
# The same host on a port agents may not use.
PLAIN_URL=http://example.com/
PROBE_SECONDS=10
TRIES=3
RETRY_SECONDS=2

image="$(docker compose config --format json | jq -r .services.firewall.image)"
# This machine's own address in the agents' network.
gateway="$(docker network inspect forge-agents --format '{{(index .IPAM.Config 0).Gateway}}')"
machine_url="http://$gateway:$MACHINE_PORT/"
empty="$(mktemp -d)"
machine_listener=

cleanup() {
  [ -z "$machine_listener" ] || kill "$machine_listener" || true
  sudo ip netns pids "$LAN" 2>/dev/null | xargs -r sudo kill || true
  # The namespace takes its end of the pair with it, and so the other one.
  sudo ip netns del "$LAN" 2>/dev/null || true
  rmdir "$empty"
}
trap cleanup EXIT

fail() {
  echo "Firewall check: $*" >&2
  exit 1
}

# probe URL: whether a container in the agents' network gets an answer. An error of Docker itself
# stops the check, as it must not count as "not reached".
probe() {
  local status=0
  docker run --rm --network forge-agents "$image" timeout "$PROBE_SECONDS" wget -q -O /dev/null "$1" || status=$?
  case "$status" in
    125 | 126 | 127) fail "the probe itself failed with $status" ;;
  esac
  return "$status"
}

must_reach() {
  for _ in $(seq "$TRIES"); do
    if probe "$1"; then
      echo "Reached $1, as it should $2"
      return
    fi
    sleep "$RETRY_SECONDS"
  done
  fail "could not reach $1, and it should $2"
}

must_not_reach() {
  if probe "$1"; then
    fail "reached $1, and it should not"
  fi
  echo "Did not reach $1, as it should not"
}

sudo ip netns add "$LAN"
sudo ip link add "$LAN" type veth peer name eth0 netns "$LAN"
sudo ip address add "$LAN_GATEWAY/$LAN_PREFIX" dev "$LAN"
sudo ip link set "$LAN" up
sudo ip -n "$LAN" address add "$LAN_HOST/$LAN_PREFIX" dev eth0
sudo ip -n "$LAN" link set eth0 up
sudo ip netns exec "$LAN" python3 -m http.server "$LAN_PORT" --directory "$empty" > /dev/null 2>&1 &
python3 -m http.server "$MACHINE_PORT" --bind "$gateway" --directory "$empty" > /dev/null 2>&1 &
machine_listener=$!

# First without the rules. Unless both are reached now, "not reached" below would mean nothing.
"$(dirname "${BASH_SOURCE[0]}")/firewall-off.sh"
must_reach "$LAN_URL" 'without the rules'
must_reach "$machine_url" 'without the rules'
must_reach "$PLAIN_URL" 'without the rules'

docker compose up -d --wait firewall
must_not_reach "$LAN_URL"
must_not_reach "$machine_url"
must_not_reach "$PLAIN_URL"
must_reach http://forge:3000/health 'with the rules'
must_reach "$PUBLIC_URL" 'with the rules'
