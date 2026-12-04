#!/usr/bin/env bash
#
# install.sh — Copy plugins from ./plugins/ into ~/.config/opencode/plugins/
#
# Usage:
#   ./install.sh                 # copy every plugin
#   ./install.sh plugin1 plugin2   # copy only the named plugins
#
# Ensures the destination directory exists, installs any npm dependencies each
# plugin declares, and never deletes any plugins already installed there.
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGINS_SRC="$SCRIPT_DIR/plugins"
PLUGINS_DST="$HOME/.config/opencode/plugins"

# Build the list of plugins to install.
if [ "$#" -eq 0 ]; then
    PLUGIN_NAMES=()
    for plugin in "$PLUGINS_SRC"/*/; do
        PLUGIN_NAMES+=("$(basename "$plugin")")
    done
else
    PLUGIN_NAMES=("$@")
fi

echo "Destination: $PLUGINS_DST"

# Create the destination directory if it doesn't exist.
mkdir -p "$PLUGINS_DST"

# Copy each requested plugin without deleting or overwriting existing plugins.
for plugin_name in "${PLUGIN_NAMES[@]}"; do
    plugin_src="$PLUGINS_SRC/$plugin_name"
    if [ ! -d "$plugin_src" ]; then
        echo "  !! skipped '$plugin_name' (not found in ./plugins/)" >&2
        continue
    fi
    echo "  -> $plugin_name"
    cp -rn "$plugin_src/" "$PLUGINS_DST/"

    plugin_dst="$PLUGINS_DST/$plugin_name"

    # Install npm dependencies if the plugin declares any.
    if [ -f "$plugin_dst/package.json" ]; then
        echo "     installing npm dependencies..."
        (cd "$plugin_dst" && npm install --omit=dev --no-audit --no-fund)
    fi
done

echo
echo "Done. Plugins installed to $PLUGINS_DST (existing plugins left untouched)."
