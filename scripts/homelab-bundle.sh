#!/usr/bin/env bash
# Makes the homelab bundle, forge-homelab-X.Y.Z.tar.gz, for the versions in Chart.yaml: the files of
# homelab/ with those versions filled in, and the pipeline.yaml of that version of forge.
# Run for every release and by the end-to-end test. Needs helm.
#   scripts/homelab-bundle.sh <output dir>
set -euo pipefail

if [ $# -ne 1 ]; then
  echo "Usage: $0 <output dir>" >&2
  exit 1
fi
mkdir -p "$1"
output="$(cd "$1" && pwd)"
cd "$(dirname "${BASH_SOURCE[0]}")/.."

chart=chart/grey-mother/Chart.yaml
# By name, so a key or a .env someone keeps in homelab/ never gets into a release.
files=(compose.yaml .env.example firewall.sh litellm/config.yaml files/README.md README.md)

# checked NAME VERSION: prints VERSION, or stops when it is not X.Y.Z.
checked() {
  if ! [[ "$2" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "The version of $1 in $chart, '$2', is not X.Y.Z" >&2
    exit 1
  fi
  echo "$2"
}

component() {
  local version
  version="$(awk -v name="$1" '
    $1 == "-" && $2 == "name:" { found = ($3 == name) }
    found && $1 == "version:" { print $2; exit }' "$chart")"
  checked "$1" "$version"
}

version="$(awk '/^version:/ { print $2 }' "$chart")"
version="$(checked grey-mother "$version")"
forge="$(component forge)"
forge_ui="$(component forge-ui)"
forge_controller="$(component forge-controller)"
agent="$(component agent)"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
name="forge-homelab-$version"

for file in "${files[@]}"; do
  mkdir -p "$(dirname "$work/$name/$file")"
  sed -e "s/@VERSION@/$version/g" \
    -e "s/@FORGE_VERSION@/$forge/g" \
    -e "s/@FORGE_UI_VERSION@/$forge_ui/g" \
    -e "s/@FORGE_CONTROLLER_VERSION@/$forge_controller/g" \
    -e "s/@AGENT_VERSION@/$agent/g" \
    "homelab/$file" > "$work/$name/$file"
done
if grep -rnE '@[A-Z_]+@' "$work/$name" >&2; then
  echo 'The placeholders above have no version' >&2
  exit 1
fi

# Forge's image does not have its pipeline.yaml; only its chart does.
helm pull oci://ghcr.io/grey-mother/charts/forge --version "$forge" --untar --untardir "$work/chart" >&2
cp "$work/chart/forge/pipeline.yaml" "$work/$name/pipeline.yaml"

tar -czf "$output/$name.tar.gz" --owner=0 --group=0 -C "$work" "$name"
echo "$output/$name.tar.gz"
