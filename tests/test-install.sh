#!/usr/bin/env bash
#
# End-to-end tests for install.sh's replace/upgrade behavior.
#
# Hermetic: each run uses a copy of install.sh in a throwaway pseudo-repository
# (SCRIPT_DIR follows the copy, so it reads that repository's plugins/) and
# HOME is pointed at a throwaway home, so the real ~/.config/opencode/plugins
# and its staging directory are never read or written.
#
# Usage: bash tests/test-install.sh
#
# A selective mv shim also exercises the locked-directory fallback without
# relying on Windows filesystem behavior.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mkdir -p "${TMPDIR:-$HOME/tmp/agent}"
WORK="$(mktemp -d "${TMPDIR:-$HOME/tmp/agent}/gc-oc-plugins-install-test.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

FAKE_HOME="$WORK/home"
REPO_COPY="$WORK/repo"
FIXTURE="$REPO_COPY/plugins/demo"
DEST="$FAKE_HOME/.config/opencode/plugins/demo"
STAGING="$FAKE_HOME/.config/opencode/.gc-oc-plugins-staging"

PASSED=0

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

ok() {
    PASSED=$((PASSED + 1))
    echo "ok $PASSED - $*"
}

expect_file() {
    local path="$1" expected="$2"
    [ -f "$path" ] || fail "missing file: $path"
    [ "$(cat "$path")" = "$expected" ] \
        || fail "$path contains '$(cat "$path")', expected '$expected'"
}

run_install() {
    HOME="$FAKE_HOME" bash "$REPO_COPY/install.sh" "$@"
}

expect_no_staging_leftovers() {
    local leftover
    leftover="$(find "$STAGING" -mindepth 1 -print -quit 2>/dev/null || true)"
    [ -z "$leftover" ] || fail "staging area not cleaned up: $leftover"
}

mkdir -p "$FAKE_HOME" "$FIXTURE"
cp "$REPO_ROOT/install.sh" "$REPO_COPY/install.sh"
chmod +x "$REPO_COPY/install.sh"

# --- Scenario A: a rename-based replacement preserves user settings --------
printf '# v1\n' > "$FIXTURE/index.js"
printf 'demo v1\n' > "$FIXTURE/README.md"

run_install demo > "$WORK/a-initial.log" 2>&1 || fail "initial install failed"
expect_file "$DEST/index.js" '# v1'
ok "fresh install copies the plugin"

mkdir -p "$DEST/nested/deeper"
printf 'user options\n' > "$DEST/options.json"
printf 'user buttons\n' > "$DEST/buttons.json"
printf 'user ladder\n' > "$DEST/ladder.json"
printf 'nested options\n' > "$DEST/nested/options.json"
printf 'deep local\n' > "$DEST/nested/deeper/chain.local.json"

printf '# v2\n' > "$FIXTURE/index.js"
printf 'demo v2\n' > "$FIXTURE/README.md"
printf 'added in v2\n' > "$FIXTURE/added.js"

run_install demo > "$WORK/a-replace.log" 2>&1 || fail "replacement install failed"
grep -q -- '-> demo' "$WORK/a-replace.log" \
    || fail "v2 was not installed; output: $(cat "$WORK/a-replace.log")"
expect_file "$DEST/index.js" '# v2'
expect_file "$DEST/added.js" 'added in v2'
expect_file "$DEST/options.json" 'user options'
expect_file "$DEST/buttons.json" 'user buttons'
expect_file "$DEST/ladder.json" 'user ladder'
expect_file "$DEST/nested/options.json" 'nested options'
expect_file "$DEST/nested/deeper/chain.local.json" 'deep local'
expect_no_staging_leftovers
ok "replacement installs new code and preserves settings at every depth"

# --- Scenario B: user settings alone do not force a reinstall --------------
touch "$WORK/b-marker"
sleep 1
run_install demo > "$WORK/b-idempotent.log" 2>&1 || fail "idempotence run failed"
grep -q -- '== demo (already installed; up to date)' "$WORK/b-idempotent.log" \
    || fail "plugin with only user-config differences was not reported up to date; output: $(cat "$WORK/b-idempotent.log")"
[ -z "$(find "$DEST" -newer "$WORK/b-marker" -print)" ] \
    || fail "up-to-date plugin directory was modified"
ok "user settings are ignored by the up-to-date check (no reinstall)"

# --- Scenario C: --update still replaces code and keeps settings -----------
printf '# v3\n' > "$FIXTURE/index.js"
rm -f "$FIXTURE/added.js"

run_install --update demo > "$WORK/c-update.log" 2>&1 || fail "--update run failed"
grep -q -- '-> demo' "$WORK/c-update.log" \
    || fail "--update did not replace the plugin; output: $(cat "$WORK/c-update.log")"
expect_file "$DEST/index.js" '# v3'
[ ! -e "$DEST/added.js" ] || fail "stale file from v2 survived --update"
expect_file "$DEST/options.json" 'user options'
expect_file "$DEST/nested/deeper/chain.local.json" 'deep local'
expect_no_staging_leftovers
ok "--update replaces code, drops stale files, and preserves settings"

# --- Scenario D: the user's settings beat a repo-shipped config -----------
printf 'repo default options\n' > "$FIXTURE/options.json"
printf 'repo local layer\n' > "$FIXTURE/extra.local.json"
printf '# v4\n' > "$FIXTURE/index.js"

run_install demo > "$WORK/d-source-config.log" 2>&1 || fail "source-config run failed"
expect_file "$DEST/index.js" '# v4'
expect_file "$DEST/options.json" 'user options'
expect_file "$DEST/extra.local.json" 'repo local layer'
expect_file "$DEST/nested/options.json" 'nested options'
ok "saved user settings win over config files shipped by the source"

# --- Regression fixtures: selectively fail copies and simulate a locked dir --
mkdir -p "$WORK/bin"
REAL_CP="$(command -v cp)"
REAL_FIND="$(command -v find)"
REAL_MV="$(command -v mv)"
REAL_MKDIR="$(command -v mkdir)"
REAL_RM="$(command -v rm)"
REAL_TAR="$(command -v tar)"
export REAL_CP REAL_FIND REAL_MV REAL_MKDIR REAL_RM REAL_TAR
cat > "$WORK/bin/cp" <<'EOF'
#!/usr/bin/env bash
set -eu
src="${@: -2:1}"
dst="${@: -1}"
case "${INJECT_MODE:-}:$src:$dst" in
    rename:*'/.saved-'*|locked:*'/.saved-'*|stage:*'/.saved-'*|race-extract:*'/.saved-'*) echo 'saved copy touched' >> "$INJECT_TRACE" ;;
esac
case "${INJECT_MODE:-}:$src:$dst" in
    save:*/save-fail/options.json:*/.saved-*/options.json)
        printf 'partial copy\n' > "$dst"
        echo 'failed partial save' >> "$INJECT_TRACE"
        exit 1 ;;
    restore:*/.saved-*-restore-fail/options.json:*)
        echo 'failed options restore' >> "$INJECT_TRACE"
        exit 1 ;;
    restore:*/.saved-*-restore-fail/ladder.json:*)
        "$REAL_CP" "$@"
        echo 'successful ladder restore' >> "$INJECT_TRACE"
        exit 0 ;;
    restore-once:*/.saved-*-restore-fail/options.json:*)
        if [ ! -e "$INJECT_TRACE.once" ]; then
            : > "$INJECT_TRACE.once"
            echo 'failed options restore once' >> "$INJECT_TRACE"
            exit 1
        fi ;;
    race-save:*/race-save/ladder.json:*/.saved-*/ladder.json)
        "$REAL_CP" "$@"
        ln -s private-config.json "$INJECT_LIVE/options.json"
        snapshot "$HOME" "$INJECT_HOME_BASELINE"
        echo 'link created during save' >> "$INJECT_TRACE"
        exit 0 ;;
    save-edit:*/demo/options.json:*/.saved-*-demo/options.json)
        "$REAL_CP" "$@"
        printf 'concurrent user edit\n' > "$src"
        snapshot "$HOME" "$INJECT_HOME_BASELINE"
        echo 'edited live options after saving' >> "$INJECT_TRACE"
        exit 0 ;;
esac
exec "$REAL_CP" "$@"
EOF
cat > "$WORK/bin/find" <<'EOF'
#!/usr/bin/env bash
set -eu
# Deterministically exercise a successful copy after a failed one in cleanup.
case "${INJECT_MODE:-}:$PWD" in
    restore:*/.saved-*-restore-fail|restore-once:*/.saved-*-restore-fail)
        printf './options.json\0./ladder.json\0'
        exit 0 ;;
esac
# Fail only the in-place wipe of the live plugin, before it deletes anything.
# Other find calls scan with -name or from '.', not this invocation.
case "${INJECT_MODE:-}" in
    wipe-fail)
        if [ "${1:-}" = "${INJECT_LIVE:-}" ] && [ "${2:-}" = -mindepth ]; then
            echo 'wipe failed before deletion' >> "$INJECT_TRACE"
            exit 1
        fi ;;
esac
exec "$REAL_FIND" "$@"
EOF
cat > "$WORK/bin/mv" <<'EOF'
#!/usr/bin/env bash
set -eu
case "${INJECT_MODE:-}:${1:-}" in
    rollback-ok:*/run.*/rollback-ok|rollback-fail:*/run.*/rollback-fail)
        backup="${1%/*}/.old-${INJECT_MODE}"
        printf 'edit in old directory\n' > "$backup/options.json"
        snapshot "$backup/options.json" "$INJECT_HOME_BASELINE"
        echo 'stage publish failed' >> "$INJECT_TRACE"
        exit 1 ;;
    rollback-fail:*/run.*/.old-rollback-fail)
        echo 'rollback move failed' >> "$INJECT_TRACE"
        exit 1 ;;
esac
if [ "${1:-}" = "${INJECT_LOCKED:-}" ]; then
    echo 'live move attempted' >> "$INJECT_TRACE"
    if [ "${INJECT_MODE:-}" = interrupt-aside ]; then
        "$REAL_MV" "$@"
        echo 'interrupted after moving old directory' >> "$INJECT_TRACE"
        kill -TERM "$PPID"
        exit 0
    fi
    if [ "${INJECT_MODE:-}" = race-fallback ]; then
        ln -s private-config.json "$INJECT_LIVE/options.json"
        snapshot "$HOME" "$INJECT_HOME_BASELINE"
        echo 'link created during failed rename' >> "$INJECT_TRACE"
        exit 1
    fi
    if [ "${INJECT_MODE:-}" = wipe-fail ]; then
        printf 'concurrent edit\n' > "$INJECT_LIVE/options.json"
        echo 'concurrent edit written during failed rename' >> "$INJECT_TRACE"
        exit 1
    fi
    if [ "${INJECT_MODE:-}" = locked ] || [ "${INJECT_MODE:-}" = extract-fail ]; then
        exit 1
    fi
fi
exec "$REAL_MV" "$@"
EOF
for command in mkdir rm; do
    cat > "$WORK/bin/$command" <<'EOF'
#!/usr/bin/env bash
set -eu
case "${INJECT_MODE:-}" in
    save-edit)
        if [ "${0##*/}" = rm ]; then
            for arg in "$@"; do
                case "$arg" in
                    */.old-demo) echo 'failed old backup removal' >> "$INJECT_TRACE"; exit 1 ;;
                esac
            done
        fi ;;
    rename|locked|stage|race-extract)
        for arg in "$@"; do
            case "$arg" in *'/.saved-'*) echo 'saved directory touched' >> "$INJECT_TRACE" ;; esac
        done ;;
esac
case "${0##*/}" in
    mkdir) exec "$REAL_MKDIR" "$@" ;;
    rm) exec "$REAL_RM" "$@" ;;
esac
EOF
done
cat > "$WORK/bin/tar" <<'EOF'
#!/usr/bin/env bash
set -eu
case "${INJECT_MODE:-}:$PWD:${1:-}" in
    stage:*/run.*/stage-link:-xf)
        "$REAL_TAR" "$@"
        ln -s "$INJECT_TARGET" "$PWD/staged-link"
        exit 0 ;;
    race-extract:*/run.*/race-extract:-xf)
        "$REAL_TAR" "$@"
        ln -s private-config.json "$INJECT_LIVE/options.json"
        snapshot "$HOME" "$INJECT_HOME_BASELINE"
        echo 'link created during staging extraction' >> "$INJECT_TRACE"
        exit 0 ;;
    extract-fail:*/plugins/extract-fail:-xf)
        echo 'in-place extraction failed' >> "$INJECT_TRACE"
        exit 1 ;;
esac
exec "$REAL_TAR" "$@"
EOF
chmod +x "$WORK/bin/cp" "$WORK/bin/find" "$WORK/bin/mv" "$WORK/bin/mkdir" "$WORK/bin/rm" "$WORK/bin/tar"
INJECT_TRACE="$WORK/inject.trace"
export INJECT_TRACE

# --- Regression 6: incomplete saves never overwrite the intact original ----
mkdir -p "$REPO_COPY/plugins/save-fail"
printf 'old code\n' > "$REPO_COPY/plugins/save-fail/index.js"
run_install save-fail > "$WORK/save-initial.log" 2>&1 || fail "save fixture install failed"
SAVE_DEST="$FAKE_HOME/.config/opencode/plugins/save-fail"
printf 'complete original options\n' > "$SAVE_DEST/options.json"
printf 'new code\n' > "$REPO_COPY/plugins/save-fail/index.js"
: > "$INJECT_TRACE"
if INJECT_MODE=save PATH="$WORK/bin:$PATH" run_install --update save-fail > "$WORK/save-fail.log" 2>&1; then
    fail "partial save unexpectedly succeeded"
fi
grep -q 'failed partial save' "$INJECT_TRACE" || fail "partial save injection did not run"
expect_file "$SAVE_DEST/options.json" 'complete original options'
expect_file "$SAVE_DEST/index.js" 'old code'
expect_no_staging_leftovers
ok "partial save failure leaves the live original intact"

# --- Regression 7: an early restore failure retains the entire saved copy --
mkdir -p "$REPO_COPY/plugins/restore-fail"
printf 'old code\n' > "$REPO_COPY/plugins/restore-fail/index.js"
run_install restore-fail > "$WORK/restore-initial.log" 2>&1 || fail "restore fixture install failed"
RESTORE_DEST="$FAKE_HOME/.config/opencode/plugins/restore-fail"
printf 'original options\n' > "$RESTORE_DEST/options.json"
printf 'original ladder\n' > "$RESTORE_DEST/ladder.json"
printf 'new code\n' > "$REPO_COPY/plugins/restore-fail/index.js"
: > "$INJECT_TRACE"
if INJECT_MODE=restore PATH="$WORK/bin:$PATH" run_install --update restore-fail > "$WORK/restore-fail.log" 2>&1; then
    fail "failed restore unexpectedly succeeded"
fi
awk '/failed options restore/ { failed=1 } /successful ladder restore/ && failed { later=1 } END { exit !later }' "$INJECT_TRACE" \
    || fail "restore injection did not fail options before succeeding on ladder"
saved_dirs=("$STAGING"/.saved-*-restore-fail)
[ "${#saved_dirs[@]}" -eq 1 ] && [ -d "${saved_dirs[0]}" ] || fail "saved restore directory missing"
expect_file "${saved_dirs[0]}/options.json" 'original options'
expect_file "${saved_dirs[0]}/ladder.json" 'original ladder'
grep -Fq "they remain in ${saved_dirs[0]}" "$WORK/restore-fail.log" \
    || fail "saved directory was not reported"
# Retry with a transient failure: even if the EXIT retry succeeds, the first
# failure must leave the complete save available for inspection/recovery.
cp -p "${saved_dirs[0]}/options.json" "$RESTORE_DEST/options.json"
rm -rf "${saved_dirs[0]}"
: > "$INJECT_TRACE"
if INJECT_MODE=restore-once PATH="$WORK/bin:$PATH" run_install --update restore-fail > "$WORK/restore-once.log" 2>&1; then
    fail "transient restore failure unexpectedly succeeded"
fi
grep -q 'failed options restore once' "$INJECT_TRACE" || fail "transient restore injection did not run"
saved_dirs=("$STAGING"/.saved-*-restore-fail)
[ "${#saved_dirs[@]}" -eq 1 ] && [ -d "${saved_dirs[0]}" ] || fail "save lost after successful retry"
expect_file "${saved_dirs[0]}/options.json" 'original options'
expect_file "$RESTORE_DEST/options.json" 'original options'
grep -Fq "user settings remain in ${saved_dirs[0]}" "$WORK/restore-once.log" \
    || fail "save retained after successful retry was not reported"
rm -rf "${saved_dirs[0]}"
expect_no_staging_leftovers
ok "failed options restore followed by successful ladder restore retains and reports saved directory"

# Snapshot contents, symlink targets, inode and nanosecond mtime without
# following links. Ignore only the installer's transient staging tree; its
# contents are checked separately for residue.
snapshot() {
    python3 - "$1" "$STAGING" > "$2" <<'PY'
import hashlib, json, os, stat, sys
root, staging = map(os.path.abspath, sys.argv[1:])
entries = []
def visit(path):
    if path == staging:
        return
    st = os.lstat(path)
    item = [os.path.relpath(path, root), st.st_mode, st.st_ino, st.st_mtime_ns]
    if stat.S_ISLNK(st.st_mode):
        item.append(os.readlink(path))
    elif stat.S_ISREG(st.st_mode):
        with open(path, 'rb') as file:
            item.append(hashlib.sha256(file.read()).hexdigest())
    entries.append(item)
    if stat.S_ISDIR(st.st_mode):
        for name in sorted(os.listdir(path)):
            visit(os.path.join(path, name))
visit(root)
print(json.dumps(entries, ensure_ascii=True))
PY
}
export STAGING
export -f snapshot

# Test plain and forced updates, both with and without the locked-directory
# injection. Refusal must happen before either replacement branch is entered.
assert_refused() {
    local name="$1" reason="$2" offender="$3" mode option log rc
    local live="$FAKE_HOME/.config/opencode/plugins/$name"
    local -a args
    for option in plain update; do
        args=()
        [ "$option" = plain ] || args+=(--update)
        for mode in rename locked; do
            snapshot "$FAKE_HOME" "$WORK/home-before.json"
            snapshot "$WORK/external" "$WORK/external-before.json"
            snapshot "$WORK/around" "$WORK/around-before.json"
            : > "$INJECT_TRACE"
            log="$WORK/refuse-$name-$option-$mode.log"
            rc=0
            if [ "$name" = cycle ]; then
                INJECT_LOCKED="$live" INJECT_MODE="$mode" PATH="$WORK/bin:$PATH" \
                    timeout 10 env HOME="$FAKE_HOME" bash "$REPO_COPY/install.sh" "${args[@]}" "$name" > "$log" 2>&1 || rc=$?
            else
                INJECT_LOCKED="$live" INJECT_MODE="$mode" PATH="$WORK/bin:$PATH" \
                    run_install "${args[@]}" "$name" > "$log" 2>&1 || rc=$?
            fi
            [ "$rc" -eq 1 ] || fail "$name $option $mode returned $rc instead of refusal (or timed out)"
            grep -Fq "refusing '$name': $reason: $offender" "$log" || fail "missing refusal diagnostic: $(cat "$log")"
            grep -Fq '1 plugin(s) refused' "$log" || fail "missing refusal summary"
            ! grep -q 'restoring saved user settings' "$log" || fail "trap restored a refused plugin"
            [ ! -s "$INJECT_TRACE" ] || fail "refused plugin reached save or move: $(cat "$INJECT_TRACE")"
            expect_no_staging_leftovers
            snapshot "$FAKE_HOME" "$WORK/home-after.json"
            snapshot "$WORK/external" "$WORK/external-after.json"
            snapshot "$WORK/around" "$WORK/around-after.json"
            cmp -s "$WORK/home-before.json" "$WORK/home-after.json" || fail "$name changed fake HOME on refusal"
            cmp -s "$WORK/external-before.json" "$WORK/external-after.json" || fail "$name changed external data"
            cmp -s "$WORK/around-before.json" "$WORK/around-after.json" || fail "$name changed surrounding sentinels"
        done
    done
}

mkdir -p "$WORK/external/settings" "$WORK/external/shipped" "$WORK/around" "$FAKE_HOME/sentinels"
printf 'external options\n' > "$WORK/external/settings/options.json"
printf 'external shipped sentinel\n' > "$WORK/external/shipped/options.json"
printf 'around sentinel\n' > "$WORK/around/sentinel"
printf 'home sentinel\n' > "$FAKE_HOME/sentinels/sentinel"

# --- Regression 8: symlinked config to an internal target is refused -------
mkdir -p "$REPO_COPY/plugins/links"
printf 'old code\n' > "$REPO_COPY/plugins/links/index.js"
run_install links > "$WORK/links-initial.log" 2>&1 || fail "links fixture install failed"
LINK_DEST="$FAKE_HOME/.config/opencode/plugins/links"
printf 'private user settings\n' > "$LINK_DEST/private-config.json"
ln -s private-config.json "$LINK_DEST/options.json"
ln -s "$WORK/missing-target" "$LINK_DEST/missing.local.json"
printf 'new code\n' > "$REPO_COPY/plugins/links/index.js"
assert_refused links 'symlinked user config' "$LINK_DEST/options.json"
expect_file "$LINK_DEST/private-config.json" 'private user settings'
ok "symlinked config and its internal target are untouched on refusal"

# --- Regression 9: a symlinked directory may hide user configs ------------
mkdir -p "$REPO_COPY/plugins/link-dir"
printf 'old code\n' > "$REPO_COPY/plugins/link-dir/index.js"
run_install link-dir > "$WORK/link-dir-initial.log" 2>&1 || fail "link-dir fixture install failed"
DIR_DEST="$FAKE_HOME/.config/opencode/plugins/link-dir"
ln -s "$WORK/external/settings" "$DIR_DEST/subdir"
printf 'new code\n' > "$REPO_COPY/plugins/link-dir/index.js"
assert_refused link-dir 'symlinked directory' "$DIR_DEST/subdir"
ok "symlinked installed directory and external settings are untouched on refusal"

# --- Regression 10: shipped parent links may redirect config restore -------
mkdir -p "$REPO_COPY/plugins/shipped-link"
printf 'old code\n' > "$REPO_COPY/plugins/shipped-link/index.js"
run_install shipped-link > "$WORK/shipped-initial.log" 2>&1 || fail "shipped-link fixture install failed"
SHIP_DEST="$FAKE_HOME/.config/opencode/plugins/shipped-link"
mkdir -p "$SHIP_DEST/nested"
printf 'private nested settings\n' > "$SHIP_DEST/nested/options.json"
ln -s "$WORK/external/shipped" "$REPO_COPY/plugins/shipped-link/nested"
printf 'new code\n' > "$REPO_COPY/plugins/shipped-link/index.js"
assert_refused shipped-link 'source symlink' "$REPO_COPY/plugins/shipped-link/nested"
ok "shipped parent symlink is refused before it can redirect restoration"

# --- Regression 11: cyclic links are refused without traversal -------------
mkdir -p "$REPO_COPY/plugins/cycle"
printf 'old code\n' > "$REPO_COPY/plugins/cycle/index.js"
run_install cycle > "$WORK/cycle-initial.log" 2>&1 || fail "cycle fixture install failed"
CYCLE_DEST="$FAKE_HOME/.config/opencode/plugins/cycle"
ln -s cycle "$CYCLE_DEST/cycle"
printf 'new code\n' > "$REPO_COPY/plugins/cycle/index.js"
assert_refused cycle 'unresolved or cyclic symlink' "$CYCLE_DEST/cycle"
ok "cyclic symlink is refused without following it"

# --- Regression 12: node_modules links do not block either replace path ----
mkdir -p "$REPO_COPY/plugins/node-safe/node_modules/.bin"
printf 'old code\n' > "$REPO_COPY/plugins/node-safe/index.js"
ln -s "$WORK/external/settings" "$REPO_COPY/plugins/node-safe/node_modules/.bin/source-link"
run_install node-safe > "$WORK/node-initial.log" 2>&1 || fail "node fixture install failed"
NODE_DEST="$FAKE_HOME/.config/opencode/plugins/node-safe"
printf 'regular user settings\n' > "$NODE_DEST/options.json"
for mode in rename locked; do
    mkdir -p "$NODE_DEST/node_modules/.bin"
    ln -s "$WORK/external/settings" "$NODE_DEST/node_modules/linked-dir"
    ln -s "$WORK/external/settings/options.json" "$NODE_DEST/node_modules/.bin/link"
    printf 'new code %s\n' "$mode" > "$REPO_COPY/plugins/node-safe/index.js"
    : > "$INJECT_TRACE"
    INJECT_LOCKED="$NODE_DEST" INJECT_MODE="$mode" PATH="$WORK/bin:$PATH" \
        run_install --update node-safe > "$WORK/node-$mode.log" 2>&1 || fail "$mode update with node_modules links failed"
    grep -q 'live move attempted' "$INJECT_TRACE" || fail "$mode did not reach replacement"
    expect_file "$NODE_DEST/index.js" "new code $mode"
    expect_file "$NODE_DEST/options.json" 'regular user settings'
    [ ! -e "$NODE_DEST/node_modules" ] || fail "node_modules was preserved"
done
grep -q 'in place (installed directory is locked)' "$WORK/node-locked.log" || fail "locked fallback was not exercised"
expect_no_staging_leftovers
ok "node_modules symlinks are ignored; regular configs survive rename and locked updates"

# --- Regression 13: links introduced in staging are also refused ---------
mkdir -p "$REPO_COPY/plugins/stage-link"
printf 'old code\n' > "$REPO_COPY/plugins/stage-link/index.js"
run_install stage-link > "$WORK/stage-initial.log" 2>&1 || fail "stage fixture install failed"
STAGE_DEST="$FAKE_HOME/.config/opencode/plugins/stage-link"
printf 'regular user settings\n' > "$STAGE_DEST/options.json"
printf 'new code\n' > "$REPO_COPY/plugins/stage-link/index.js"
snapshot "$FAKE_HOME" "$WORK/stage-home-before.json"
snapshot "$WORK/external" "$WORK/stage-external-before.json"
: > "$INJECT_TRACE"
if INJECT_LOCKED="$STAGE_DEST" INJECT_TARGET="$WORK/external/shipped" INJECT_MODE=stage PATH="$WORK/bin:$PATH" \
    run_install --update stage-link > "$WORK/stage-refuse.log" 2>&1; then
    fail "stage symlink unexpectedly accepted"
fi
grep -Fq "refusing 'stage-link': staged symlink:" "$WORK/stage-refuse.log" || fail "missing staged symlink diagnostic"
grep -Fq '/stage-link/staged-link' "$WORK/stage-refuse.log" || fail "missing staged symlink path"
grep -Fq '1 plugin(s) refused' "$WORK/stage-refuse.log" || fail "missing staged refusal summary"
[ ! -s "$INJECT_TRACE" ] || fail "staged refusal reached save or move"
! grep -q 'restoring saved user settings' "$WORK/stage-refuse.log" || fail "trap restored a staged refusal"
expect_no_staging_leftovers
snapshot "$FAKE_HOME" "$WORK/stage-home-after.json"
snapshot "$WORK/external" "$WORK/stage-external-after.json"
cmp -s "$WORK/stage-home-before.json" "$WORK/stage-home-after.json" || fail "staged refusal changed fake HOME"
cmp -s "$WORK/stage-external-before.json" "$WORK/stage-external-after.json" || fail "staged refusal changed external data"
ok "a symlink introduced in staging is refused before replacing the live plugin"

# A refused plugin does not prevent later safe plugins from being updated.
printf 'continued code\n' > "$REPO_COPY/plugins/node-safe/index.js"
if run_install --update links node-safe > "$WORK/continue.log" 2>&1; then
    fail "mixed safe/refused run unexpectedly succeeded"
fi
grep -Fq "refusing 'links'" "$WORK/continue.log" || fail "mixed run did not report refusal"
grep -Fq '1 plugin(s) refused' "$WORK/continue.log" || fail "mixed run did not summarize refusal"
expect_file "$NODE_DEST/index.js" 'continued code'
expect_file "$NODE_DEST/options.json" 'regular user settings'
expect_file "$LINK_DEST/private-config.json" 'private user settings'
expect_no_staging_leftovers
ok "refusal is summarized while later safe plugins still update"

# --- Regression 15: a live config link created during staging is refused ---
# Also inject after saving and during a failed rename, to exercise the later
# checks immediately before both replacement paths.
for mode in race-extract race-save race-fallback; do
    mkdir -p "$REPO_COPY/plugins/$mode"
    printf 'old code\n' > "$REPO_COPY/plugins/$mode/index.js"
    run_install "$mode" > "$WORK/$mode-initial.log" 2>&1 || fail "$mode fixture install failed"
    RACE_DEST="$FAKE_HOME/.config/opencode/plugins/$mode"
    printf 'private user settings\n' > "$RACE_DEST/private-config.json"
    printf 'regular ladder\n' > "$RACE_DEST/ladder.json"
    printf 'new code\n' > "$REPO_COPY/plugins/$mode/index.js"
    snapshot "$RACE_DEST/private-config.json" "$WORK/$mode-target-before.json"
    snapshot "$WORK/external" "$WORK/$mode-external-before.json"
    snapshot "$WORK/around" "$WORK/$mode-around-before.json"
    : > "$INJECT_TRACE"
    rc=0
    INJECT_LIVE="$RACE_DEST" INJECT_LOCKED="$RACE_DEST" INJECT_MODE="$mode" \
        INJECT_HOME_BASELINE="$WORK/$mode-home-before.json" PATH="$WORK/bin:$PATH" \
        run_install --update "$mode" > "$WORK/$mode-refuse.log" 2>&1 || rc=$?
    [ "$rc" -eq 1 ] || fail "$mode returned $rc rather than refusal"
    grep -Fq "refusing '$mode': symlinked user config: $RACE_DEST/options.json" "$WORK/$mode-refuse.log" \
        || fail "$mode missing refusal diagnostic: $(cat "$WORK/$mode-refuse.log")"
    grep -Fq '1 plugin(s) refused' "$WORK/$mode-refuse.log" || fail "$mode missing refusal summary"
    grep -Fq 'link created during ' "$INJECT_TRACE" || fail "$mode injection did not run"
    if [ "$mode" = race-extract ]; then
        [ "$(wc -l < "$INJECT_TRACE")" -eq 1 ] || fail "staging race reached save or publish"
    fi
    ! grep -q 'restoring saved user settings' "$WORK/$mode-refuse.log" || fail "$mode restored onto untouched plugin"
    [ -L "$RACE_DEST/options.json" ] && [ "$(readlink "$RACE_DEST/options.json")" = private-config.json ] \
        || fail "$mode lost the injected config link"
    expect_file "$RACE_DEST/private-config.json" 'private user settings'
    expect_file "$RACE_DEST/index.js" 'old code'
    expect_no_staging_leftovers
    snapshot "$FAKE_HOME" "$WORK/$mode-home-after.json"
    snapshot "$RACE_DEST/private-config.json" "$WORK/$mode-target-after.json"
    snapshot "$WORK/external" "$WORK/$mode-external-after.json"
    snapshot "$WORK/around" "$WORK/$mode-around-after.json"
    cmp -s "$WORK/$mode-home-before.json" "$WORK/$mode-home-after.json" || fail "$mode changed fake HOME after injection"
    cmp -s "$WORK/$mode-target-before.json" "$WORK/$mode-target-after.json" || fail "$mode changed target contents or mtime"
    cmp -s "$WORK/$mode-external-before.json" "$WORK/$mode-external-after.json" || fail "$mode changed external data"
    cmp -s "$WORK/$mode-around-before.json" "$WORK/$mode-around-after.json" || fail "$mode changed surrounding sentinels"
done
ok "live symlinks created during staging, saving, or failed rename are refused with targets intact"

# --- Regression 16: a pre-rename error must not restore a stale snapshot ----
snapshot "$WORK/external" "$WORK/save-edit-external-before.json"
snapshot "$WORK/around" "$WORK/save-edit-around-before.json"
: > "$INJECT_TRACE"
rc=0
INJECT_MODE=save-edit INJECT_HOME_BASELINE="$WORK/save-edit-home-before.json" PATH="$WORK/bin:$PATH" \
    run_install --update demo > "$WORK/save-edit.log" 2>&1 || rc=$?
[ "$rc" -eq 1 ] || fail "pre-rename failure returned $rc instead of 1"
grep -Fq 'edited live options after saving' "$INJECT_TRACE" || fail "concurrent edit injection did not run"
grep -Fq 'failed old backup removal' "$INJECT_TRACE" || fail "backup removal failure injection did not run"
expect_file "$DEST/options.json" 'concurrent user edit'
expect_file "$DEST/index.js" '# v4'
! grep -q 'restoring saved user settings' "$WORK/save-edit.log" || fail "cleanup restored onto the untouched plugin"
saved_dirs=("$STAGING"/.saved-*-demo)
[ "${#saved_dirs[@]}" -eq 1 ] && [ -d "${saved_dirs[0]}" ] || fail "pre-rename saved directory missing"
expect_file "${saved_dirs[0]}/options.json" 'user options'
grep -Fq "remain in ${saved_dirs[0]}" "$WORK/save-edit.log" || fail "pre-rename saved directory was not reported"
leftover="$(find "$STAGING" -mindepth 1 -maxdepth 1 ! -name '.saved-*-demo' -print -quit)"
[ -z "$leftover" ] || fail "run staging was not cleaned: $leftover"
snapshot "$FAKE_HOME" "$WORK/save-edit-home-after.json"
snapshot "$WORK/external" "$WORK/save-edit-external-after.json"
snapshot "$WORK/around" "$WORK/save-edit-around-after.json"
cmp -s "$WORK/save-edit-home-before.json" "$WORK/save-edit-home-after.json" || fail "pre-rename failure changed fake HOME after the edit"
cmp -s "$WORK/save-edit-external-before.json" "$WORK/save-edit-external-after.json" || fail "pre-rename failure changed external data"
cmp -s "$WORK/save-edit-around-before.json" "$WORK/save-edit-around-after.json" || fail "pre-rename failure changed surrounding sentinels"
rm -rf "${saved_dirs[0]}"
expect_no_staging_leftovers

# Failed publication rolls the old directory back without overwriting a later
# edit. If the rollback itself fails, no empty plugin directory is created and
# the saved config is still retained and reported.
for mode in rollback-ok rollback-fail; do
    mkdir -p "$REPO_COPY/plugins/$mode"
    printf 'old code\n' > "$REPO_COPY/plugins/$mode/index.js"
    run_install "$mode" > "$WORK/$mode-initial.log" 2>&1 || fail "$mode fixture install failed"
    ROLLBACK_DEST="$FAKE_HOME/.config/opencode/plugins/$mode"
    printf 'saved original\n' > "$ROLLBACK_DEST/options.json"
    printf 'new code\n' > "$REPO_COPY/plugins/$mode/index.js"
    : > "$INJECT_TRACE"
    rc=0
    INJECT_MODE="$mode" INJECT_LOCKED="$ROLLBACK_DEST" \
        INJECT_HOME_BASELINE="$WORK/$mode-old.json" PATH="$WORK/bin:$PATH" \
        run_install --update "$mode" > "$WORK/$mode.log" 2>&1 || rc=$?
    [ "$rc" -eq 1 ] || fail "$mode returned $rc instead of 1"
    grep -Fq 'stage publish failed' "$INJECT_TRACE" || fail "$mode did not inject publish failure"
    ! grep -q 'restoring saved user settings' "$WORK/$mode.log" || fail "$mode incorrectly restored the snapshot"
    saved_dirs=("$STAGING"/.saved-*"-$mode")
    [ "${#saved_dirs[@]}" -eq 1 ] && [ -d "${saved_dirs[0]}" ] || fail "$mode lost saved settings"
    expect_file "${saved_dirs[0]}/options.json" 'saved original'
    grep -Fq "remain in ${saved_dirs[0]}" "$WORK/$mode.log" || fail "$mode did not report saved settings"
    if [ "$mode" = rollback-ok ]; then
        expect_file "$ROLLBACK_DEST/options.json" 'edit in old directory'
        expect_file "$ROLLBACK_DEST/index.js" 'old code'
        snapshot "$ROLLBACK_DEST/options.json" "$WORK/$mode-after.json"
        cmp -s "$WORK/$mode-old.json" "$WORK/$mode-after.json" || fail "rollback changed the edited config"
    else
        grep -Fq 'rollback move failed' "$INJECT_TRACE" || fail "rollback failure injection did not run"
        [ ! -e "$ROLLBACK_DEST" ] && [ ! -L "$ROLLBACK_DEST" ] || fail "rollback failure created a plugin directory"
        stage_dirs=("$STAGING"/run.*)
        [ "${#stage_dirs[@]}" -eq 1 ] && [ -d "${stage_dirs[0]}" ] || fail "rollback failure lost the old directory"
        old_backup="${stage_dirs[0]}/.old-$mode"
        expect_file "$old_backup/options.json" 'edit in old directory'
        expect_file "$old_backup/index.js" 'old code'
        grep -Fq "previous plugin remains in $old_backup" "$WORK/$mode.log" || fail "rollback backup was not reported"
        snapshot "$old_backup/options.json" "$WORK/$mode-after.json"
        cmp -s "$WORK/$mode-old.json" "$WORK/$mode-after.json" || fail "rollback failure changed the edited config"
        rm -rf "${stage_dirs[0]}"
    fi
    rm -rf "${saved_dirs[0]}"
    expect_no_staging_leftovers
done

# Interrupt immediately after the live-to-backup move: cleanup must retain
# both the snapshot and the recoverable old plugin directory.
mkdir -p "$REPO_COPY/plugins/interrupt-aside"
printf 'old code\n' > "$REPO_COPY/plugins/interrupt-aside/index.js"
run_install interrupt-aside > "$WORK/interrupt-initial.log" 2>&1 || fail "interrupt fixture install failed"
INTERRUPT_DEST="$FAKE_HOME/.config/opencode/plugins/interrupt-aside"
printf 'saved original\n' > "$INTERRUPT_DEST/options.json"
printf 'new code\n' > "$REPO_COPY/plugins/interrupt-aside/index.js"
: > "$INJECT_TRACE"
rc=0
INJECT_MODE=interrupt-aside INJECT_LOCKED="$INTERRUPT_DEST" PATH="$WORK/bin:$PATH" \
    run_install --update interrupt-aside > "$WORK/interrupt.log" 2>&1 || rc=$?
[ "$rc" -ne 0 ] || fail "interrupted installer unexpectedly succeeded"
grep -Fq 'interrupted after moving old directory' "$INJECT_TRACE" || fail "interrupt injection did not run"
! grep -q 'restoring saved user settings' "$WORK/interrupt.log" || fail "interrupt incorrectly restored the snapshot"
[ ! -e "$INTERRUPT_DEST" ] && [ ! -L "$INTERRUPT_DEST" ] || fail "interrupt created a plugin directory"
saved_dirs=("$STAGING"/.saved-*-interrupt-aside)
stage_dirs=("$STAGING"/run.*)
[ "${#saved_dirs[@]}" -eq 1 ] && [ -d "${saved_dirs[0]}" ] || fail "interrupt lost saved settings"
[ "${#stage_dirs[@]}" -eq 1 ] && [ -d "${stage_dirs[0]}" ] || fail "interrupt lost old plugin directory"
old_backup="${stage_dirs[0]}/.old-interrupt-aside"
expect_file "${saved_dirs[0]}/options.json" 'saved original'
expect_file "$old_backup/options.json" 'saved original'
expect_file "$old_backup/index.js" 'old code'
grep -Fq "remain in ${saved_dirs[0]}" "$WORK/interrupt.log" || fail "interrupt did not report saved settings"
grep -Fq "previous plugin remains in $old_backup" "$WORK/interrupt.log" || fail "interrupt did not report old directory"
rm -rf "${saved_dirs[0]}" "${stage_dirs[0]}"
expect_no_staging_leftovers

# Once the fallback wipes the live directory, extraction failure must still
# trigger the existing restore-on-exit behavior.
mkdir -p "$REPO_COPY/plugins/extract-fail"
printf 'old code\n' > "$REPO_COPY/plugins/extract-fail/index.js"
run_install extract-fail > "$WORK/extract-initial.log" 2>&1 || fail "extraction fixture install failed"
EXTRACT_DEST="$FAKE_HOME/.config/opencode/plugins/extract-fail"
printf 'recoverable settings\n' > "$EXTRACT_DEST/options.json"
printf 'new code\n' > "$REPO_COPY/plugins/extract-fail/index.js"
: > "$INJECT_TRACE"
rc=0
INJECT_MODE=extract-fail INJECT_LOCKED="$EXTRACT_DEST" PATH="$WORK/bin:$PATH" \
    run_install --update extract-fail > "$WORK/extract-fail.log" 2>&1 || rc=$?
[ "$rc" -eq 1 ] || fail "extraction failure returned $rc instead of 1"
grep -Fq 'in-place extraction failed' "$INJECT_TRACE" || fail "extraction failure injection did not run"
grep -Fq 'restoring saved user settings' "$WORK/extract-fail.log" || fail "extraction failure did not restore"
expect_file "$EXTRACT_DEST/options.json" 'recoverable settings'
expect_no_staging_leftovers
ok "pre-rename failure preserves concurrent edit and reports the retained save"

# A wipe that fails before deleting anything leaves the live directory intact.
# The installer must not auto-restore the saved settings over it (a concurrent
# edit made during the failed rename must survive); the save is instead
# retained and reported for manual recovery.
mkdir -p "$REPO_COPY/plugins/wipe-fail"
printf 'old code\n' > "$REPO_COPY/plugins/wipe-fail/index.js"
run_install wipe-fail > "$WORK/wipe-initial.log" 2>&1 || fail "wipe fixture install failed"
WIPE_DEST="$FAKE_HOME/.config/opencode/plugins/wipe-fail"
printf 'saved original\n' > "$WIPE_DEST/options.json"
printf 'new code\n' > "$REPO_COPY/plugins/wipe-fail/index.js"
: > "$INJECT_TRACE"
rc=0
INJECT_MODE=wipe-fail INJECT_LOCKED="$WIPE_DEST" INJECT_LIVE="$WIPE_DEST" PATH="$WORK/bin:$PATH" \
    run_install --update wipe-fail > "$WORK/wipe-fail.log" 2>&1 || rc=$?
[ "$rc" -ne 0 ] || fail "wipe failure unexpectedly succeeded"
grep -Fq 'concurrent edit written during failed rename' "$INJECT_TRACE" || fail "concurrent edit injection did not run"
grep -Fq 'wipe failed before deletion' "$INJECT_TRACE" || fail "wipe failure injection did not run"
grep -Fq "replacing 'wipe-fail' in place (installed directory is locked)" "$WORK/wipe-fail.log" \
    || fail "wipe failure did not take the locked-directory fallback"
expect_file "$WIPE_DEST/options.json" 'concurrent edit'
expect_file "$WIPE_DEST/index.js" 'old code'
saved_dirs=("$STAGING"/.saved-*-wipe-fail)
[ "${#saved_dirs[@]}" -eq 1 ] && [ -d "${saved_dirs[0]}" ] || fail "wipe failure lost the saved settings"
expect_file "${saved_dirs[0]}/options.json" 'saved original'
grep -Fq "remain in ${saved_dirs[0]}" "$WORK/wipe-fail.log" || fail "wipe failure did not report the retained save"
rm -rf "${saved_dirs[0]}"
expect_no_staging_leftovers
ok "failed wipe leaves live content and the concurrent edit intact and retains the save"

echo
echo "all $PASSED scenarios passed"
