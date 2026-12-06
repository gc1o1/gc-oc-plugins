#!/usr/bin/env bash
#
# install.sh — Copy plugins from ./plugins/ into ~/.config/opencode/plugins/
#
# Usage:
#   ./install.sh                    # install every plugin
#   ./install.sh plugin1 plugin2    # install only the named plugins
#   ./install.sh --update plugin1   # replace even unchanged plugins
#   ./install.sh --install-deps latex  # also install a plugin's external tools
#
# Each plugin is staged outside the live plugin directory, its runtime npm
# dependencies are installed there, and only then is the completed directory
# moved into place. This keeps a running OpenCode server from discovering a
# plugin before its dependencies exist.
#
# An installed plugin whose files differ from ./plugins/ is replaced; one that
# already matches is left untouched. --update replaces unconditionally.
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGINS_SRC="$SCRIPT_DIR/plugins"
PLUGINS_DST="$HOME/.config/opencode/plugins"
STAGING_ROOT="$HOME/.config/opencode/.gc-oc-plugins-staging"

usage() {
    cat <<'EOF'
Usage: ./install.sh [--update] [--install-deps] [plugin ...]

  --update, --force  Replace plugins even when the installed copy matches.
  --install-deps     Let each plugin's check-deps.sh install missing external
                     programs with the system package manager.
  -h, --help         Show this help.

With no plugin names, every plugin in ./plugins/ is installed. Installed
plugins whose files differ from ./plugins/ are replaced; up-to-date ones
are left untouched. A plugin directory may ship a check-deps.sh hook; it is
run after install (and for up-to-date plugins) to report missing external
programs.
EOF
}

UPDATE=0
INSTALL_DEPS=0
DEPS_MISSING=0
PLUGIN_NAMES=()
while [ "$#" -gt 0 ]; do
    case "$1" in
        --update|--force)
            UPDATE=1
            shift
            ;;
        --install-deps)
            INSTALL_DEPS=1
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

# Whether the installed copy already matches ./plugins/. Generated content is
# ignored: node_modules, and a package-lock.json that only the installer
# created (npm install writes one when the source ships none).
plugin_matches() {
    local src="$1" dst="$2"
    local -a exclude=(-x node_modules)
    if [ ! -f "$src/package-lock.json" ]; then
        exclude+=(-x package-lock.json)
    fi
    diff -rq "${exclude[@]}" "$src" "$dst" >/dev/null 2>&1
}

# Plugins may ship an executable check-deps.sh hook. It reports missing
# external programs itself and exits nonzero when something is missing;
# --install-deps asks it to install them too. A failed check never aborts the
# installation: the plugin may still be useful with explicit commands.
check_dependencies() {
    local plugin_name="$1" plugin_dir="$2"
    local hook="$plugin_dir/check-deps.sh"
    if [ ! -f "$hook" ]; then
        return 0
    fi
    echo "     checking external dependencies..."
    if [ "$INSTALL_DEPS" -eq 1 ]; then
        bash "$hook" --install || DEPS_MISSING=$((DEPS_MISSING + 1))
    else
        bash "$hook" || DEPS_MISSING=$((DEPS_MISSING + 1))
    fi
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
        if [ "$UPDATE" -ne 1 ] && plugin_matches "$plugin_src" "$plugin_dst"; then
            echo "  == $plugin_name (already installed; up to date)"
            check_dependencies "$plugin_name" "$plugin_dst"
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

    # Publish only a complete plugin. When replacing, the old copy is moved
    # aside first so a failed publish can be rolled back. Windows may refuse
    # that rename while OpenCode holds the live plugin directory open (the
    # directory itself is locked even though its files are not); in that case
    # replace the directory's contents in place instead, keeping the
    # directory inode/handle intact.
    if [ -e "$plugin_dst" ] || [ -L "$plugin_dst" ]; then
        backup="$RUN_STAGE/.old-$plugin_name"
        rm -rf "$backup"
        if mv "$plugin_dst" "$backup" 2>/dev/null; then
            if mv "$stage" "$plugin_dst"; then
                rm -rf "$backup"
            else
                echo "     !! failed to publish '$plugin_name'; restoring previous copy" >&2
                mv "$backup" "$plugin_dst"
                exit 1
            fi
        else
            echo "     replacing '$plugin_name' in place (installed directory is locked)"
            find "$plugin_dst" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
            ( cd "$stage" && tar -cf - . ) | ( cd "$plugin_dst" && tar -xf - )
        fi
    else
        mv "$stage" "$plugin_dst"
    fi
    check_dependencies "$plugin_name" "$plugin_dst"
    INSTALLED=$((INSTALLED + 1))
done

echo
if [ "$UPDATE" -eq 1 ]; then
    echo "Done. Plugins installed to $PLUGINS_DST (existing plugins replaced with --update)."
else
    echo "Done. Plugins installed to $PLUGINS_DST (changed plugins replaced; up-to-date plugins left untouched)."
fi

if [ "$DEPS_MISSING" -gt 0 ]; then
    echo
    echo "Some plugins report missing external programs."
    if [ "$INSTALL_DEPS" -eq 1 ]; then
        echo "Install them manually using the messages above."
    else
        echo "Re-run with --install-deps to let each plugin try to install them."
        echo "If a plugin cannot install automatically, follow the commands above."
    fi
fi

if [ "$INSTALLED" -gt 0 ]; then
    echo
    echo "Restart the OpenCode background service so it reloads the installed plugins:"
    echo
    echo "    opencode service restart"
    echo
    echo "Restarting only the TUI is not enough."
fi
