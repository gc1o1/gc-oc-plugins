#!/usr/bin/env bash
#
# install.sh — Copy plugins from ./plugins/ into ~/.config/opencode/plugins/
#
# Usage:
#   ./install.sh                    # install every plugin
#   ./install.sh plugin1 plugin2    # install only the named plugins
#   ./install.sh --update plugin1   # replace already-installed plugins
#
# Each plugin is staged outside the live plugin directory, its runtime npm
# dependencies are installed there, and only then is the completed directory
# moved into place. This keeps a running OpenCode server from discovering a
# plugin before its dependencies exist.
#
# Existing plugins are left untouched unless --update is given.
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGINS_SRC="$SCRIPT_DIR/plugins"
PLUGINS_DST="$HOME/.config/opencode/plugins"
STAGING_ROOT="$HOME/.config/opencode/.gc-oc-plugins-staging"

usage() {
    cat <<'EOF'
Usage: ./install.sh [--update] [plugin ...]

  --update, --force  Replace plugins that already exist in the destination.
  -h, --help         Show this help.

With no plugin names, every plugin in ./plugins/ is installed.
EOF
}

UPDATE=0
PLUGIN_NAMES=()
while [ "$#" -gt 0 ]; do
    case "$1" in
        --update|--force)
            UPDATE=1
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        --)
            shift
            PLUGIN_NAMES+=("$@")
            break
            ;;
        -*)
            echo "unknown option: $1" >&2
            usage >&2
            exit 2
            ;;
        *)
            PLUGIN_NAMES+=("$1")
            shift
            ;;
    esac
done

# Build the list of plugins to install.
if [ "${#PLUGIN_NAMES[@]}" -eq 0 ]; then
    for plugin in "$PLUGINS_SRC"/*/; do
        PLUGIN_NAMES+=("$(basename "$plugin")")
    done
fi

echo "Destination: $PLUGINS_DST"

# Create the destination and a staging area on the same filesystem, outside
# the directory OpenCode watches for plugins.
mkdir -p "$PLUGINS_DST"
mkdir -p "$STAGING_ROOT"
RUN_STAGE="$(mktemp -d "$STAGING_ROOT/run.XXXXXX")"
cleanup() {
    rm -rf "$RUN_STAGE"
}
trap cleanup EXIT

runtime_dependency_count() {
    node -e '
        const p = require(process.argv[1])
        const deps = { ...p.dependencies, ...p.optionalDependencies }
        console.log(Object.keys(deps).length)
    ' "$1"
}

INSTALLED=0
for plugin_name in "${PLUGIN_NAMES[@]}"; do
    plugin_src="$PLUGINS_SRC/$plugin_name"
    if [ ! -d "$plugin_src" ]; then
        echo "  !! skipped '$plugin_name' (not found in ./plugins/)" >&2
        continue
    fi

    plugin_dst="$PLUGINS_DST/$plugin_name"
    if [ -e "$plugin_dst" ] || [ -L "$plugin_dst" ]; then
        if [ "$UPDATE" -ne 1 ]; then
            echo "  -- $plugin_name (already installed; left untouched)"
            continue
        fi
    fi

    echo "  -> $plugin_name"
    stage="$RUN_STAGE/$plugin_name"
    rm -rf "$stage"
    mkdir -p "$stage"

    # Copy the plugin without any local node_modules so dependencies are
    # installed fresh in the staging directory.
    (
        cd "$plugin_src"
        tar --exclude='./node_modules' -cf - .
    ) | (
        cd "$stage"
        tar -xf -
    )

    if [ -f "$stage/package.json" ]; then
        runtime_deps="$(runtime_dependency_count "$stage/package.json")"
        if [ "$runtime_deps" -gt 0 ]; then
            command -v npm >/dev/null 2>&1 || {
                echo "     !! npm is required to install dependencies for '$plugin_name'" >&2
                exit 1
            }
            echo "     installing npm dependencies..."
            if [ -f "$stage/package-lock.json" ]; then
                (cd "$stage" && npm ci --omit=dev --no-audit --no-fund)
            else
                (cd "$stage" && npm install --omit=dev --no-audit --no-fund)
            fi
            (cd "$stage" && npm ls --omit=dev --depth=0 >/dev/null)
        fi
    fi

    # Publish only a complete plugin. With --update the old copy is moved
    # aside first so a failed publish can be rolled back.
    if [ -e "$plugin_dst" ] || [ -L "$plugin_dst" ]; then
        backup="$RUN_STAGE/.old-$plugin_name"
        rm -rf "$backup"
        mv "$plugin_dst" "$backup"
        if mv "$stage" "$plugin_dst"; then
            rm -rf "$backup"
        else
            echo "     !! failed to publish '$plugin_name'; restoring previous copy" >&2
            mv "$backup" "$plugin_dst"
            exit 1
        fi
    else
        mv "$stage" "$plugin_dst"
    fi
    INSTALLED=$((INSTALLED + 1))
done

echo
if [ "$UPDATE" -eq 1 ]; then
    echo "Done. Plugins installed to $PLUGINS_DST (existing plugins replaced with --update)."
else
    echo "Done. Plugins installed to $PLUGINS_DST (existing plugins left untouched)."
fi

if [ "$INSTALLED" -gt 0 ]; then
    echo
    echo "Restart the OpenCode background service so it reloads the installed plugins:"
    echo
    echo "    opencode service restart"
    echo
    echo "Restarting only the TUI is not enough."
fi
