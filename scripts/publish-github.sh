#!/usr/bin/env bash
# v0.8.27: Öffentlichen GitHub-Snapshot aus dem internen Repository erzeugen.
#
# Der Snapshot entsteht per `git archive main` — über die export-ignore-
# Attribute in .gitattributes bleiben die rein internen Dateien (AGENTS.md,
# TODO.md) automatisch draußen. Das Skript setzt im Snapshot zusätzlich
# `private: false` in package.json und pusht an das GitHub-Remote.
#
# Sicherheit:
#   - verweigert den Lauf, wenn das Remote keine github.com-URL ist
#   - scannt den Snapshot auf interne Infos (Gitea-IP, Token-Pfade,
#     /home/coder) und auf die internen Dateien selbst (Doppel-Sicherung)
#   - --dry-run erzeugt + prüft den Snapshot, ohne etwas zu pushen
#
# Modi:
#   (Standard)  Snapshot als neuen Commit an main anhängen und pushen.
#   --reset     Frische Historie (ein Commit) per Force-Push — für den
#               INITIALLEN Launch, wenn das GitHub-Repo noch eine alte
#               (interne) Historie enthält.
#   --dry-run   Nur Snapshot erzeugen + prüfen, nichts pushen.
#
# Aufruf: scripts/publish-github.sh [--reset] [--dry-run]
set -euo pipefail

cd "$(dirname "$0")/.."

REMOTE="${GITHUB_REMOTE:-github}"
BRANCH="main"
RESET=0
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --reset)   RESET=1 ;;
    --dry-run) DRY_RUN=1 ;;
    *) echo "Unbekanntes Argument: $arg" >&2; exit 2 ;;
  esac
done

# --- 0) Remote-Check -------------------------------------------------------
REMOTE_URL=$(git remote get-url "$REMOTE" 2>/dev/null || true)
case "$REMOTE_URL" in
  *github.com*) ;;
  *) echo "FEHLER: Remote '$REMOTE' ist keine github.com-URL ('$REMOTE_URL')." >&2
     echo "       Das Skript pusht NUR nach GitHub." >&2; exit 1 ;;
esac

VERSION=$(node -p "require('./package.json').version")
echo "=== GitHub-Publish v$VERSION (Remote: $REMOTE, Branch: $BRANCH) ==="

# --- 1) Snapshot per git archive (export-ignore wird respektiert) ----------
TMP=$(mktemp -d /tmp/opencode/gh-publish-XXXXXX)
trap 'rm -rf "$TMP"' EXIT
git archive --format=tar "$BRANCH" | tar -x -C "$TMP"
echo "Snapshot erzeugt: $(find "$TMP" -type f | wc -l) Dateien"

# Doppel-Sicherung: interne Dateien dürfen NICHT im Snapshot sein.
for f in AGENTS.md TODO.md; do
  if [ -e "$TMP/$f" ]; then
    echo "FEHLER: '$f' ist im Snapshot (export-ignore fehlt in .gitattributes?)." >&2
    exit 1
  fi
done

# --- 2) package.json: private -> false -------------------------------------
(cd "$TMP" && node -e '
const fs = require("fs");
const p = "package.json";
const j = JSON.parse(fs.readFileSync(p, "utf8"));
j.private = false;
fs.writeFileSync(p, JSON.stringify(j, null, 2) + "\n");
')
echo "package.json: private=false gesetzt"

# --- 3) Sicherheits-Scan ----------------------------------------------------
# publish-github.sh ist ausgenommen: es enthält die Suchmuster selbst
# (als Erkennungs-Strings), das wäre ein Selbst-Treffer.
if grep -rEl "192\.168\.|gitea/token|github/token|/home/coder" "$TMP" \
  --exclude=publish-github.sh 2>/dev/null; then
  echo "FEHLER: Interne Infos im Snapshot gefunden (siehe oben)." >&2
  exit 1
fi
echo "Sicherheits-Scan: sauber (keine internen Infos)"

# --- 4) Dry-Run? -------------------------------------------------------------
if [ "$DRY_RUN" = "1" ]; then
  echo ""
  echo "=== DRY-RUN: Snapshot-Struktur (Top-Level) ==="
  ls -1 "$TMP"
  echo ""
  echo "=== DRY-RUN: package.json (Kopf) ==="
  head -12 "$TMP/package.json"
  echo ""
  echo "Dry-Run beendet — nichts gepusht."
  exit 0
fi

# --- 5) Commit + Push --------------------------------------------------------
cd "$TMP"
git init -q -b "$BRANCH"
# Das temporäre Repo kennt das Remote noch nicht (frische Historie) –
# für den Push muss es hier angelegt werden.
git remote add "$REMOTE" "$REMOTE_URL"
git add -A
git -c user.name="Peter" -c user.email="ansgar.guntwin@gmail.com" \
  commit -q -m "v$VERSION — öffentlicher Snapshot (aus internem Repo, interne Dateien entfernt)"

if [ "$RESET" = "1" ]; then
  echo "Force-Push (frische Historie, --reset)…"
  git push -f "$REMOTE" "$BRANCH"
else
  echo "Push (neuer Commit)…"
  git push "$REMOTE" "$BRANCH"
fi

echo ""
echo "Fertig: v$VERSION an $REMOTE/$BRANCH gepusht."
echo "Hinweis: Das GitHub-Repo muss für den Launch auf 'public' gestellt werden"
echo "(GitHub-Web oder API) — dieses Skript ändert die Sichtbarkeit nicht."
