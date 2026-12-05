#!/usr/bin/env bash
# Model-check AdminOverrides.tla, one property at a time, and compare the
# results with known-findings.txt.
#
# Exit 0: every property passes, or fails only as a known finding records.
# Exit 1: a property that passed now fails, or TLC could not run the model.
#
# Counterexamples go to verification/admin-overrides/out/<property>.txt.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
version=1.7.4
sha256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
jar="${XDG_CACHE_HOME:-$HOME/.cache}/highlanderhub/tla2tools-$version.jar"

if [[ ! -f "$jar" ]]; then
  mkdir -p "$(dirname "$jar")"
  echo "Downloading tla2tools.jar v$version (2.3 MB) from github.com/tlaplus/tlaplus ..."
  curl -fsSL -o "$jar.part" "https://github.com/tlaplus/tlaplus/releases/download/v$version/tla2tools.jar"
  mv "$jar.part" "$jar"
fi
if [[ "$(shasum -a 256 "$jar" | cut -d' ' -f1)" != "$sha256" ]]; then
  echo "Checksum mismatch for $jar; delete it and rerun." >&2
  exit 1
fi

properties=(TypeOK DeletedStaysDeleted AdminEditKept DifferentNeverMerged)
known=" $( (grep -v "^#" "$here/known-findings.txt" || true) | awk "{print \$1}" | tr "\n" " ") "
out="$here/out"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$out"
cp "$here/AdminOverrides.tla" "$work/"

status=0
for property in "${properties[@]}"; do
  { grep -v '^INVARIANT' "$here/AdminOverrides.cfg"; echo "INVARIANT $property"; } > "$work/$property.cfg"
  log="$out/$property.txt"
  (cd "$work" && java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto \
      -metadir "$work/states-$property" -config "$property.cfg" AdminOverrides.tla) > "$log" 2>&1 || true
  states="$(grep -Eo '[0-9,]+ distinct states found' "$log" | head -1 | cut -d' ' -f1 || true)"
  if grep -q "Model checking completed. No error has been found" "$log"; then
    result=PASS
  elif grep -q "is violated" "$log"; then
    result=VIOLATED
  elif grep -q "Deadlock reached" "$log"; then
    result=STALL
  else
    result=ERROR
  fi
  case "$result:$known" in
    PASS:*" $property "*) note="known finding no longer reproduces: remove it from known-findings.txt" ;;
    PASS:*)               note="" ;;
    VIOLATED:*" $property "*) note="known finding" ;;
    VIOLATED:*)           note="NEW VIOLATION, counterexample in $log"; status=1 ;;
    STALL:*)              note="the model reached a state with no next step before the run finished, see $log"; status=1 ;;
    *)                    note="TLC did not finish, see $log"; status=1 ;;
  esac
  printf '%-22s %-9s %10s states  %s\n' "$property" "$result" "${states:-?}" "$note"
done
exit $status
