#!/usr/bin/env bash
# Moves the chart to the newest published version of every component: Chart.yaml, Chart.lock and
# the README's Versions table. Changes nothing when the chart already names the newest ones.
# Prints one line, "name old new", for each component that is now ahead of origin/main.
# Run by .github/workflows/bump-components.yml, and by hand if you like. Needs helm and yq.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

chart=chart/grey-mother/Chart.yaml
main="$(git show "origin/main:$chart")"
raised=false

# edit FILE AWK-ARGUMENTS: rewrites the file with awk. yq reads the chart but does not write it,
# because it drops blank lines.
edit() {
  local file="$1" text
  shift
  text="$(awk "$@" "$file")"
  printf '%s\n' "$text" > "$file"
}

for name in $(yq '.dependencies[].name' "$chart"); do
  export name
  current="$(yq '.dependencies[] | select(.name == env(name)) | .version' "$chart")"
  repository="$(yq '.dependencies[] | select(.name == env(name)) | .repository' "$chart")"
  # Without --version helm answers with the newest release, and leaves out pre-releases.
  newest="$(helm show chart "$repository/$name" | awk '/^version:/ { print $2 }')"
  if ! [[ "$newest" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "The newest version of $name, '$newest', is not X.Y.Z" >&2
    exit 1
  fi
  if [ "$(printf '%s\n' "$current" "$newest" | sort -V | tail -1)" != "$current" ]; then
    edit "$chart" -v name="$name" -v version="$newest" '
      $1 == "-" && $2 == "name:" { found = ($3 == name) }
      found && $1 == "version:" { sub(/version:.*/, "version: " version) }
      { print }'
    raised=true
  fi
done

if [ "$raised" = true ]; then
  # Raised once per pull request: a second release that lands in the same one keeps the version.
  # Always the minor. If a component's release breaks something, change it in the pull request.
  version="$(yq .version "$chart")"
  if [ "$version" = "$(yq .version <<< "$main")" ]; then
    version="$(awk -F. '{ print $1 "." $2 + 1 ".0" }' <<< "$version")"
    edit "$chart" -v version="$version" '
      /^version:/ { $0 = "version: " version }
      /^appVersion:/ { $0 = "appVersion: \"" version "\"" }
      { print }'
  fi

  helm dependency update chart/grey-mother >&2

  # The row goes on top of the table, in place of the row this version may already have.
  row="$(yq '"| " + .version + " | " + ([.dependencies[].version] | join(" | ")) + " |"' "$chart")"
  edit README.md -v row="$row" -v old="| $version |" '
    index($0, old) == 1 { next }
    { print }
    /^\| grey-mother \|/ { header = 1; next }
    header { print row; header = 0 }'
fi

for name in $(yq '.dependencies[].name' "$chart"); do
  export name
  old="$(yq '.dependencies[] | select(.name == env(name)) | .version' <<< "$main")"
  new="$(yq '.dependencies[] | select(.name == env(name)) | .version' "$chart")"
  [ "$old" = "$new" ] || echo "$name ${old:-none} $new"
done
