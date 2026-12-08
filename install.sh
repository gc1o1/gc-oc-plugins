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
# already matches is left untouched. --update replaces unconditionally. When a
# plugin is replaced, the user's settings files (options.json, ladder.json,
# buttons.json, *.local.json, at any depth) are carried over to the new copy;
# they are ignored by the comparison, so a configured plugin is not reinstalled
# on every run. node_modules and an installer-generated package-lock.json are
# not carried over: dependencies are installed fresh.
# Plugins with symlinked settings, symlinked installed directories, or source
# symlinks (outside node_modules) are refused rather than risking user data.
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGINS_SRC="$SCRIPT_DIR/plugins"
PLUGINS_DST="$HOME/.config/opencode/plugins"
STAGING_ROOT="$HOME/.config/opencode/.gc-oc-plugins-staging"

# Files that hold user settings rather than plugin code. synch.sh strips them
# from the mirror before they can be committed (see its rsync --exclude list),
# and install.sh must keep them when it replaces a plugin. Matching is by
# basename at any depth, the same semantics as those rsync excludes.
USER_CONFIG_PATTERNS=(options.json ladder.json buttons.json '*.local.json')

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

# User settings saved out of a plugin directory while it is being replaced.
# They live outside RUN_STAGE so the EXIT trap can restore or retain them if
# the script aborts. Restoration is armed only after the live copy is replaced.
PENDING_SAVE=""
PENDING_RESTORE=""
PENDING_BACKUP=""
INCOMPLETE_SAVE=""
RESTORE_FAILED=0

# Whether a path inside a plugin directory holds user settings, judged by its
# basename so nested files such as subdir/options.json are found too.
is_user_config() {
    local base="${1##*/}" pattern
    for pattern in "${USER_CONFIG_PATTERNS[@]}"; do
        # shellcheck disable=SC2053  # $pattern is deliberately a glob, as in diff -x.
        if [[ "$base" == $pattern ]]; then
            return 0
        fi
    done
    return 1
}

# Never follow directory links when looking for unsafe layouts. An unresolved
# installed link is also refused: it could be a dangling directory or cycle.
# The source and staged tree are stricter: any link outside node_modules could
# redirect a later restore, so refuse it before touching the live plugin.
check_plugin_symlinks() {
    local root="$1" kind="$2" name="$3" entry reason unsafe=0
    local list="$RUN_STAGE/.symlinks"
    if [ -L "$root" ]; then
        echo "  !! refusing '$name': $kind plugin path is a symlink: $root" >&2
        return 1
    fi
    [ -d "$root" ] || return 0
    if ! find "$root" -name node_modules -prune -o -type l -print0 > "$list"; then
        echo "  !! refusing '$name': cannot scan $kind plugin directory: $root" >&2
        return 1
    fi
    while IFS= read -r -d '' entry; do
        reason=""
        if [ "$kind" != installed ]; then
            reason="$kind symlink"
        elif is_user_config "$entry"; then
            reason="symlinked user config"
        elif [ -d "$entry" ]; then
            reason="symlinked directory"
        elif [ ! -e "$entry" ]; then
            reason="unresolved or cyclic symlink"
        fi
        if [ -n "$reason" ]; then
            echo "  !! refusing '$name': $reason: $entry" >&2
            unsafe=1
        fi
    done < "$list"
    [ "$unsafe" -eq 0 ]
}

# Copy every user-settings file under a plugin directory into a save area,
# keeping relative paths. node_modules is pruned: dependencies are never user
# settings and the tree can be large. Preserve symlinks themselves, including
# dangling links, rather than following them into data outside the plugin.
save_user_config() {
    local from="$1" save="$2" rel
    rm -rf "$save" || return 1
    mkdir -p "$save" || return 1
    (
        cd "$from" || exit 1
        find . -name node_modules -prune -o \( -type f -o -type l \) -print0
    ) | while IFS= read -r -d '' rel; do
        rel="${rel#./}"
        is_user_config "$rel" || continue
        case "$rel" in
            */*) mkdir -p "$save/${rel%/*}" || exit 1 ;;
        esac
        cp -pP "$from/$rel" "$save/$rel" || exit 1
    done
}

# Put saved user-settings files back into a published plugin directory. This
# runs after the new copy is in place and overwrites matching files, so a file
# shipped by the repository can never replace the user's own settings.
restore_user_config() {
    local save="$1" to="$2" rel
    [ -d "$save" ] || return 0
    mkdir -p "$to" || return 1
    (
        cd "$save" || exit 1
        find . \( -type f -o -type l \) -print0
    ) | (
        failed=0
        while IFS= read -r -d '' rel; do
            rel="${rel#./}"
            case "$rel" in
                */*) mkdir -p "$to/${rel%/*}" || { failed=1; continue; } ;;
            esac
            # Remove a shipped link rather than following it and clobbering
            # its target; cp -P also restores saved links as links.
            rm -f "$to/$rel" || { failed=1; continue; }
            cp -pP "$save/$rel" "$to/$rel" || failed=1
        done
        exit "$failed"
    )
}

# After replacement, an interrupted or failed restore is retried. Before
# replacement (or after rollback), never restore over the original directory;
# retain and report the saved copy instead. An unfinished rollback also keeps
# the old plugin directory in staging for recovery.
cleanup() {
    local status=$?
    # A failed or interrupted save is incomplete and must never be restored
    # over the still-intact original. Only a completed save becomes pending.
    if [ -n "$INCOMPLETE_SAVE" ] && [ -z "$PENDING_SAVE" ]; then
        rm -rf "$INCOMPLETE_SAVE" || status=1
    fi
    if [ -n "$PENDING_SAVE" ] && [ -d "$PENDING_SAVE" ]; then
        if [ -n "$PENDING_RESTORE" ]; then
            echo "     !! restoring saved user settings into $PENDING_RESTORE" >&2
            if restore_user_config "$PENDING_SAVE" "$PENDING_RESTORE"; then
                if [ "$RESTORE_FAILED" -eq 0 ]; then
                    rm -rf "$PENDING_SAVE" || status=1
                else
                    echo "     !! a restore failed earlier; user settings remain in $PENDING_SAVE" >&2
                    status=1
                fi
            else
                echo "     !! could not restore user settings; they remain in $PENDING_SAVE" >&2
                status=1
            fi
        else
            echo "     !! saved user settings remain in $PENDING_SAVE" >&2
            status=1
        fi
    fi
    if [ -n "$PENDING_BACKUP" ] && { [ -e "$PENDING_BACKUP" ] || [ -L "$PENDING_BACKUP" ]; }; then
        echo "     !! previous plugin remains in $PENDING_BACKUP" >&2
        status=1
    else
        rm -rf "$RUN_STAGE" || status=1
    fi
    exit "$status"
}
trap cleanup EXIT

runtime_dependency_count() {
    node -e '
        const p = require(process.argv[1])
        const deps = { ...p.dependencies, ...p.optionalDependencies }
        console.log(Object.keys(deps).length)
    ' "$1"
}

# Print the plugin files that the up-to-date check compares, relative to DIR
# and sorted. node_modules, user settings, and (when SKIP_LOCK is 1) an
# installer-generated package-lock.json are omitted.
comparable_files() {
    local dir="$1" skip_lock="$2" rel
    (
        cd "$dir" || exit 1
        find . -name node_modules -prune -o -type f -print0
    ) | while IFS= read -r -d '' rel; do
        rel="${rel#./}"
        if is_user_config "$rel"; then
            continue
        fi
        if [ "$skip_lock" -eq 1 ] && [ "${rel##*/}" = package-lock.json ]; then
            continue
        fi
        printf '%s\n' "$rel"
    done | LC_ALL=C sort
}

# Whether the installed copy already matches ./plugins/. Generated content and
# per-user settings are ignored: node_modules, a package-lock.json that only
# the installer created (npm install writes one when the source ships none),
# and the user-config files that install.sh preserves across replacements.
# A plain `diff -rq -x ...` is not enough: it hides excluded files but still
# reports a directory present only on the installed side, so a plugin with a
# nested user-config file would reinstall on every run. Compare the filtered
# file lists and their contents instead.
# Tradeoff: if ./plugins/ ever legitimately shipped one of those user-config
# files, an installed copy differing only in that file would be reported as up
# to date and never refreshed. synch.sh strips them, so the repository should
# not ship any.
plugin_matches() {
    local src="$1" dst="$2" rel src_files skip_lock=0
    if [ ! -f "$src/package-lock.json" ]; then
        skip_lock=1
    fi
    src_files="$(comparable_files "$src" "$skip_lock")"
    [ "$src_files" = "$(comparable_files "$dst" "$skip_lock")" ] || return 1
    while IFS= read -r rel; do
        [ -n "$rel" ] || continue
        diff -q "$src/$rel" "$dst/$rel" >/dev/null 2>&1 || return 1
    done <<< "$src_files"
    return 0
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
REFUSED=0
for plugin_name in "${PLUGIN_NAMES[@]}"; do
    plugin_src="$PLUGINS_SRC/$plugin_name"
    if [ ! -d "$plugin_src" ]; then
        echo "  !! skipped '$plugin_name' (not found in ./plugins/)" >&2
        continue
    fi

    plugin_dst="$PLUGINS_DST/$plugin_name"
    # Check before comparison, dependency hooks, or any live-directory change:
    # even an apparently up-to-date plugin may have an unsafe config layout.
    unsafe=0
    check_plugin_symlinks "$plugin_src" source "$plugin_name" || unsafe=1
    check_plugin_symlinks "$plugin_dst" installed "$plugin_name" || unsafe=1
    if [ "$unsafe" -ne 0 ]; then
        REFUSED=$((REFUSED + 1))
        continue
    fi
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

    # Staging can take time; recheck both trees before saving anything.
    unsafe=0
    check_plugin_symlinks "$stage" staged "$plugin_name" || unsafe=1
    check_plugin_symlinks "$plugin_dst" installed "$plugin_name" || unsafe=1
    if [ "$unsafe" -ne 0 ]; then
        REFUSED=$((REFUSED + 1))
        continue
    fi

    # Publish only a complete plugin. When replacing, the old copy is moved
    # aside first so a failed publish can be rolled back. Windows may refuse
    # that rename while OpenCode holds the live plugin directory open (the
    # directory itself is locked even though its files are not); in that case
    # replace the directory's contents in place instead, keeping the
    # directory inode/handle intact. Both replace paths save the user's
    # settings before touching the installed copy and restore them afterwards.
    if [ -e "$plugin_dst" ] || [ -L "$plugin_dst" ]; then
        saved="$STAGING_ROOT/.saved-$(basename "$RUN_STAGE")-$plugin_name"
        # A non-directory destination (for example a dangling symlink) holds no
        # settings; replacing it keeps the previous behavior.
        if [ -d "$plugin_dst" ]; then
            INCOMPLETE_SAVE="$saved"
            save_user_config "$plugin_dst" "$saved"
            PENDING_SAVE="$saved"
            INCOMPLETE_SAVE=""
        fi

        backup="$RUN_STAGE/.old-$plugin_name"
        rm -rf "$backup"

        # Check again after saving, as close to the live rename as possible.
        # These checks cannot lock out concurrent writers: a symlink can still
        # appear after a scan and before/during rename, wipe, or restoration.
        # Likewise, edits made after saving may be overwritten by the normal
        # restore or by an EXIT retry after the plugin has been replaced.
        unsafe=0
        check_plugin_symlinks "$stage" staged "$plugin_name" || unsafe=1
        check_plugin_symlinks "$plugin_dst" installed "$plugin_name" || unsafe=1
        if [ "$unsafe" -ne 0 ]; then
            # The live directory is still intact; do not restore over it.
            PENDING_SAVE=""
            PENDING_RESTORE=""
            rm -rf "$saved"
            REFUSED=$((REFUSED + 1))
            continue
        fi

        # Arm backup retention before the rename so an interruption cannot
        # make cleanup delete the only remaining copy of the old directory.
        PENDING_BACKUP="$backup"
        if mv "$plugin_dst" "$backup" 2>/dev/null; then
            if mv "$stage" "$plugin_dst"; then
                PENDING_BACKUP=""
                PENDING_RESTORE="$plugin_dst"
                restore_user_config "$saved" "$plugin_dst" || { RESTORE_FAILED=1; exit 1; }
                PENDING_SAVE=""
                PENDING_RESTORE=""
                rm -rf "$saved" "$backup"
            else
                echo "     !! failed to publish '$plugin_name'; restoring previous copy" >&2
                mv "$backup" "$plugin_dst"
                PENDING_BACKUP=""
                exit 1
            fi
        else
            # If a failed rename nevertheless left a backup, preserve it and
            # do not attempt the in-place wipe.
            if [ -e "$backup" ] || [ -L "$backup" ]; then
                echo "     !! failed to move '$plugin_name' aside" >&2
                exit 1
            fi
            PENDING_BACKUP=""
            echo "     replacing '$plugin_name' in place (installed directory is locked)"
            # A failed rename can itself take time, so rescan before the wipe.
            unsafe=0
            check_plugin_symlinks "$stage" staged "$plugin_name" || unsafe=1
            check_plugin_symlinks "$plugin_dst" installed "$plugin_name" || unsafe=1
            if [ "$unsafe" -ne 0 ]; then
                PENDING_SAVE=""
                PENDING_RESTORE=""
                rm -rf "$saved"
                REFUSED=$((REFUSED + 1))
                continue
            fi
            find "$plugin_dst" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
            # Arm the restore only after the wipe has emptied the directory;
            # on failure, retain the save instead of restoring over live content.
            PENDING_RESTORE="$plugin_dst"
            if ! ( cd "$stage" && tar -cf - . ) | ( cd "$plugin_dst" && tar -xf - ); then
                echo "     !! failed to publish '$plugin_name'; restoring saved user settings" >&2
                exit 1
            fi
            restore_user_config "$saved" "$plugin_dst" || { RESTORE_FAILED=1; exit 1; }
            PENDING_SAVE=""
            PENDING_RESTORE=""
            rm -rf "$saved"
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

if [ "$REFUSED" -gt 0 ]; then
    echo "     !! $REFUSED plugin(s) refused due to unsafe symlinks or scan errors; see diagnostics above." >&2
    exit 1
fi
