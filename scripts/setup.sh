#!/usr/bin/env bash
# Einmaliges Setup der Entwicklungsumgebung (Linux, ohne sudo).
# Installiert: Node.js 22 (~/.local), Miniforge (~/.local/miniforge3),
# Conda-Env "osrm" mit osmium + openjdk 21, npm-Abhängigkeiten.
set -euo pipefail
cd "$(dirname "$0")/.."

LOCAL="$HOME/.local"
MINIFORGE="$LOCAL/miniforge3"
ENV_BIN="$MINIFORGE/envs/osrm/bin"

echo "==> Node.js"
if [ ! -x "$LOCAL/bin/node" ]; then
  curl -fsSL https://nodejs.org/dist/v22.23.5/node-v22.23.5-linux-x64.tar.xz \
    | tar -xJ -C "$LOCAL" --strip-components=1
fi
export PATH="$LOCAL/bin:$PATH"
node --version

echo "==> Miniforge"
if [ ! -x "$MINIFORGE/bin/conda" ]; then
  curl -fsSL https://github.com/conda-forge/miniforge/releases/latest/download/Miniforge3-Linux-x86_64.sh \
    | bash -s -- -b -p "$MINIFORGE"
fi

echo "==> Conda-Env 'osrm' (osmium + openjdk 21)"
"$MINIFORGE/bin/conda" create -y -n osrm -c conda-forge osmium-tool openjdk=21

echo "==> GraphHopper-Jar"
[ -f resources/osrm/graphhopper-web.jar ] || \
  curl -fsSL -o resources/osrm/graphhopper-web.jar \
  https://github.com/graphhopper/graphhopper/releases/download/11.1/graphhopper-web-11.1.jar

echo "==> npm install"
npm install --no-audit --no-fund

echo ""
echo "Fertig. PATH-Eintrag in .bashrc sicherstellen:"
echo '  export PATH="$HOME/.local/bin:$PATH"'
echo "Tests:"
echo "  npm test"
echo "  npm run test:integration"
