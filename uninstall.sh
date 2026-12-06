#!/usr/bin/env bash
#
# uninstall.sh — Remove plugins installed from ./plugins/ from
# ~/.config/opencode/plugins/
#
# Usage:
#   ./uninstall.sh                    # remove every plugin in this repo
#   ./uninstall.sh plugin1 plugin2    # remove only the named plugins
#   ./uninstall.sh --yes plugin1      # skip the confirmation prompt
#
# Only plugin names present in ./plugins/ are accepted. Plugin state stored
# outside the plugin directory is left untouched.
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGINS_SRC="$SCRIPT_DIR/plugins"
PLUGINS_DST="$HOME/.config/opencode/plugins"
STAGING_ROOT="$HOME/.config/opencode/.gc-oc-plugins-staging"

usage() {
    cat <<'EOF'
Usage: ./uninstall.sh [--yes] [plugin ...]

  --yes, -y          Remove without asking for confirmation.
  -h, --help         Show this help.

With no plugin names, every plugin in ./plugins/ is removed from the
destination. Only plugins that are currently installed are touched.
EOF
}

ASSUME_YES=0
PLUGIN_NAMES=()
while [ "$#" -gt 0 ]; do
    case "$1" in
        --yes|-y)
            ASSUME_YES=1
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

if [ "${#PLUGIN_NAMES[@]}" -eq 0 ]; then
    for plugin in "$PLUGINS_SRC"/*/; do
        PLUGIN_NAMES+=("$(basename "$plugin")")
    done
fi

# Validate every requested name before removing anything. This prevents a
# typo or path fragment from pointing rm outside the installed plugin tree.
for plugin_name in "${PLUGIN_NAMES[@]}"; do
    case "$plugin_name" in
        ""|.|..|*/*)
            echo "  !! invalid plugin name: '$plugin_name'" >&2
            exit 2
            ;;
    esac
    if [ ! -d "$PLUGINS_SRC/$plugin_name" ]; then
        echo "  !! unknown plugin: '$plugin_name' (not found in ./plugins/)" >&2
        exit 2
    fi
done

if [ ! -d "$PLUGINS_DST" ]; then
    echo "Nothing to remove: $PLUGINS_DST does not exist."
    exit 0
fi

TARGETS=()
for plugin_name in "${PLUGIN_NAMES[@]}"; do
    plugin_dst="$PLUGINS_DST/$plugin_name"
    if [ -e "$plugin_dst" ] || [ -L "$plugin_dst" ]; then
        TARGETS+=("$plugin_name")
    fi
done

if [ "${#TARGETS[@]}" -eq 0 ]; then
    echo "Nothing to remove: none of the requested plugins are installed."
    exit 0
fi

if [ "$ASSUME_YES" -ne 1 ]; then
    echo
    echo "The following plugin(s) will be removed from $PLUGINS_DST:"
    printf '  %s\n' "${TARGETS[@]}"
    if [ -t 0 ]; then
        read -r -p "Continue? [y/N] " reply
        case "$reply" in
            [yY]|[yY][eE][sS]) ;;
            *)
                echo "Aborted."
                exit 1
                ;;
        esac
    else
        echo "Refusing to remove plugins without confirmation; rerun with --yes." >&2
        exit 1
    fi
fi

# Move each plugin out of the watched directory before deleting it. This keeps
# OpenCode from observing a partially deleted plugin tree.
mkdir -p "$STAGING_ROOT"
RUN_STAGE="$(mktemp -d "$STAGING_ROOT/run.XXXXXX")"
cleanup() {
    rm -rf "$RUN_STAGE"
}
trap cleanup EXIT

for plugin_name in "${TARGETS[@]}"; do
    echo "  <- $plugin_name"
    mv "$PLUGINS_DST/$plugin_name" "$RUN_STAGE/$plugin_name"
done

echo
echo "Done. Removed ${#TARGETS[@]} plugin(s) from $PLUGINS_DST."
