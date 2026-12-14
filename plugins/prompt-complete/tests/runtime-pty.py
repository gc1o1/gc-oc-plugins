#!/usr/bin/env python3
"""Isolated real-V2 smoke test, using only a local deterministic fake provider.

Usage: python3 tests/runtime-pty.py /absolute/path/to/v2-binary
No shared configuration, running service, real model calls, or prompt submission.
Artifacts are retained under OpenCode's temporary directory for debugging.
"""
import fcntl
import http.server
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time

PLUGIN = Path(__file__).resolve().parents[1]
SCRATCH = Path(tempfile.gettempdir()) / "opencode"
SCRATCH.mkdir(parents=True, exist_ok=True)
ROOT = Path(tempfile.mkdtemp(prefix="prompt-complete-pty-", dir=SCRATCH))
REQUESTS = []
REPLY = "1. and add regression tests\n2. and add unit tests\n3. to be safe\n4. and update the docs\n5. and refactor the helper"


class Provider(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        # Keep every reply in flight long enough for the candidate list (and,
        # once the chip is enabled in settings, the "thinking" chip state) to
        # be sampled deterministically by the probe.
        time.sleep(0.7)
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        REQUESTS.append(body)
        response = {
            "id": "test-completion", "object": "chat.completion", "created": 1,
            "model": "fast", "choices": [{"index": 0, "message": {"role": "assistant", "content": REPLY}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
        }
        self.send_response(200)
        if body.get("stream"):
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for delta, finish in [({"role": "assistant", "content": REPLY}, None), ({}, "stop")]:
                chunk = {"id": "test-completion", "object": "chat.completion.chunk", "created": 1, "model": "fast", "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
                self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
            self.wfile.write(b"data: [DONE]\n\n")
        else:
            data = json.dumps(response).encode()
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)


def main():
    binary = Path(sys.argv[1])
    assert binary.is_absolute() and binary.is_file()
    # The dialog-persistence phase edits the user config; the original file
    # text captured here is restored in the finally below, so a developer's
    # own tuning is never clobbered by a test run.
    options_file = ROOT / "config/opencode/plugin-options/prompt-complete.json"
    options_before = options_file.read_text() if options_file.exists() else None
    provider = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Provider)
    threading.Thread(target=provider.serve_forever, daemon=True).start()
    config = ROOT / "config/opencode"
    config.mkdir(parents=True)
    probe = ROOT / "probe"
    probe.mkdir()
    (probe / "package.json").write_text(json.dumps({"name": "completion-probe", "type": "module", "main": "index.js", "exports": {".": "./index.js", "./tui": "./tui.js"}}))
    (probe / "index.js").write_text('export default {id:"completion-probe",setup(){}}')
    state = ROOT / "state.json"
    (probe / "tui.js").write_text('''
import {writeFileSync,existsSync} from "node:fs";
import {editorSnapshot} from ''' + json.dumps(str(PLUGIN / "tui.js")) + ''';
export default {id:"completion-probe",setup(ctx){
 const keys=[]; const onKey=e=>keys.push({name:e.name,sequence:e.sequence,meta:e.meta,option:e.option,ctrl:e.ctrl});
 ctx.renderer.keyInput.on("keypress",onKey);
 let creating=false; let dispatched=false; let dispatchedKeys=false;
 const errs={settings:"",keys:"",cmds:""};
 const dispatchCmd=(title,fallback,key)=>{try{
  const list=ctx.keymap.commands()??[];
  errs.cmds=list.map(c=>String(c.id)+"="+String(c.title)).join("|").slice(0,1200);
  const hit=list.find(c=>c.title===title)||list.find(c=>c.id===fallback);
  if(!hit){errs[key]="no command matched";return}
  ctx.keymap.dispatch(hit.id);
 }catch(e){errs[key]=String(e&&e.message||e)}};
 const timer=setInterval(()=>{
  if(!creating && existsSync(''' + json.dumps(str(ROOT / "create-session")) + ''')){
   creating=true;
   ctx.client.session.create({title:"Completion smoke"}).then(r=>{
    const s=r.data??r; ctx.ui.router.navigate({type:"session",sessionID:s.id});
   });
  }
  if(!dispatched && existsSync(''' + json.dumps(str(ROOT / "run-settings")) + ''')){
   dispatched=true;
   dispatchCmd("Prompt completion settings","prompt-complete.settings","settings");
  }
  if(!dispatchedKeys && existsSync(''' + json.dumps(str(ROOT / "run-keys")) + ''')){
   dispatchedKeys=true;
   dispatchCmd("Prompt completion keys","prompt-complete.keys","keys");
  }
  const e=ctx.renderer.currentFocusedEditor;
  const snap=editorSnapshot(ctx);
  const texts=[]; const chip={x:null,y:null}; const chipGeoms=[]; const stack=[ctx.renderer.root]; let n=0;
  while(stack.length && n++<5000){const r=stack.pop(); if(!r)continue;
    if(r.plainText){texts.push(r.plainText);
     if(String(r.plainText).indexOf("AC")===0){try{chipGeoms.push({x:r.x,y:r.y,t:String(r.plainText)});if(chip.x===null){chip.x=r.x;chip.y=r.y}}catch{}}}
    try { stack.push(...r.getChildren()); } catch{}
  }
  writeFileSync(''' + json.dumps(str(state)) + ''',JSON.stringify({
   editor:e?{id:e.id,text:e.plainText,cursor:e.cursorOffset,traits:e.traits,focused:e.focused}:null,
    eligible:!!snap,atEnd:snap?.atEnd,route:ctx.ui.router.current(),texts,chip,chipGeoms,keys:keys.slice(-12),errs
  }));
 },100); return ()=>{clearInterval(timer);ctx.renderer.keyInput.off("keypress",onKey)};
}};
''')
    (config / "opencode.json").write_text(json.dumps({
        "model": "test/fast", "small_model": "test/fast",
        "plugins": [{"package": str(PLUGIN), "options": {"model": "test/fast"}}, str(probe)],
        "providers": {"test": {
            "name": "Test", "env": ["PROMPT_COMPLETE_TEST_KEY"],
            "package": "@opencode/ai/providers/openai-compatible",
            "settings": {"baseURL": f"http://127.0.0.1:{provider.server_port}/v1"},
            "models": {"fast": {"name": "Fast", "limit": {"context": 8192, "output": 256}}},
        }},
    }))
    (config / "cli.json").write_text(json.dumps({"animations": False}))
    env = dict(os.environ, XDG_CONFIG_HOME=str(ROOT / "config"), XDG_DATA_HOME=str(ROOT / "data"),
               XDG_CACHE_HOME=str(ROOT / "cache"), XDG_STATE_HOME=str(ROOT / "state"),
               OPENCODE_DISABLE_AUTOUPDATE="1", OPENCODE_DISABLE_CHANNEL_DB="1",
               PROMPT_COMPLETE_TEST_KEY="local-test-only", TERM="xterm-256color")
    for key in ["OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT"]:
        env.pop(key, None)
    master, slave = pty.openpty()
    fcntl.ioctl(slave, 0x5414, struct.pack("HHHH", 38, 120, 0, 0))
    process = subprocess.Popen([str(binary), "--standalone", "--log-level", "debug"],
                               cwd=ROOT, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    output = bytearray()

    def pump():
        if select.select([master], [], [], 0.05)[0]:
            try:
                data = os.read(master, 65536)
            except OSError:
                return
            output.extend(data)
            # Answer terminal probes so the host doesn't sit through timeouts.
            if b"\x1b[6n" in data:
                os.write(master, b"\x1b[1;1R")
            if b"\x1b[c" in data:
                os.write(master, b"\x1b[?1;2c")

    def wait(predicate, description, timeout=18):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            pump()
            try:
                current = json.loads(state.read_text())
                if predicate(current):
                    return current
            except (FileNotFoundError, json.JSONDecodeError):
                pass
            if process.poll() is not None:
                raise AssertionError(f"V2 exited with {process.returncode}: {description}")
        raise AssertionError("Timed out: " + description + "; last state: " + (state.read_text() if state.exists() else "none"))

    def painted_count(marker):
        """Occurrences of marker in output actually painted to the terminal.

        Element-tree presence cannot tell a visible row from one clipped to
        zero height, so visibility is asserted against the paint stream.
        """
        stream = re.sub(rb"\x1b\[[0-9;?]*[a-zA-Z]", b"", bytes(output))
        stream = re.sub(rb"\x1b\][^\x07]*\x07", b"", stream)
        return stream.count(marker.encode())

    def wait_painted(marker, baseline, description, timeout=18):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            pump()
            if painted_count(marker) > baseline:
                return
            if process.poll() is not None:
                raise AssertionError(f"V2 exited with {process.returncode}: {description}")
        raise AssertionError("Never painted: " + description)

    def painted_within(marker, baseline, timeout=2.5):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            pump()
            if painted_count(marker) > baseline:
                return True
            if process.poll() is not None:
                return False
        return False

    def tree_within(marker, timeout=6):
        """True once marker shows up in the element tree, without raising."""
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            pump()
            try:
                if any(marker in t for t in json.loads(state.read_text())["texts"]):
                    return True
            except (FileNotFoundError, json.JSONDecodeError, KeyError):
                pass
            if process.poll() is not None:
                return False
        return False

    try:
        wait(lambda s: s["editor"] is not None, "prompt focus")
        prefix = "Please improve this function"
        os.write(master, prefix.encode())
        initial = wait(lambda s: s["editor"]["text"] == prefix, "typed prefix")
        assert initial["eligible"], initial
        assert initial["atEnd"], initial
        # The footer AC chip is off by default: no AC text anywhere yet, and
        # no chip geometry at all (the slot renders null, so no empty text
        # node occupies the footer status chain).
        assert not any(t == "AC" or t.startswith("AC ") for t in initial["texts"]), initial["texts"]
        assert initial["chip"]["x"] is None and not initial.get("chipGeoms"), initial.get("chipGeoms")
        # Automatic mode is gone: typing alone must request nothing.
        idle_paint = painted_count("1-5 insert")
        assert not painted_within("1-5 insert", idle_paint, 2.0), "typing must not request a completion"
        assert len(REQUESTS) == 0, REQUESTS
        # Baselines are captured before Alt+C paints the list.
        footer_paint = painted_count("1-5 insert")
        rows_paint = painted_count("and add unit tests")
        os.write(master, b"\x1bc")  # Alt+C (default trigger key): propose candidates
        ready = wait(lambda s: any("↑↓ pick" in t for t in s["texts"]), "candidate list")
        wait_painted("1-5 insert", footer_paint, "candidate list footer paints")
        wait_painted("and add unit tests", rows_paint, "candidate rows paint")
        assert ready["editor"]["text"] == prefix, "Nothing may insert automatically"
        assert len(REQUESTS) == 1, REQUESTS
        assert len(REQUESTS[0]["messages"]) <= 2, "No transcript sent to generation"
        os.write(master, b"\x1b[B")  # Down: pick candidate 2
        wait(lambda s: any("› 2." in t for t in s["texts"]) and any("and add unit tests" in t for t in s["texts"]), "picked candidate row")
        os.write(master, b"\r")  # Enter inserts the pick
        accepted = wait(lambda s: s["editor"]["text"] == prefix + " and add unit tests", "Enter insertion")
        assert accepted["route"]["type"] == "home", "Accept must not submit/create a session"
        # Non-ASCII end-of-buffer offsets are checked on the real host rather
        # than guessed from UTF-16 JavaScript indices.
        os.write(master, b"\x01\x0b")  # Ctrl+A Ctrl+K: remove current input
        wait(lambda s: s["editor"]["text"] == "", "clear draft")
        unicode_prefix = "Please review café and 🦊"
        os.write(master, unicode_prefix.encode())
        unicode_state = wait(lambda s: s["editor"]["text"] == unicode_prefix, "Unicode prompt")
        assert unicode_state["atEnd"], unicode_state
        os.write(master, b"\x1bc")  # Alt+C
        wait(lambda s: any("↑↓ pick" in t for t in s["texts"]), "Unicode candidate list")
        os.write(master, b"\x1b")
        wait(lambda s: not any("↑↓ pick" in t for t in s["texts"]), "Escape dismissal")
        assert len(REQUESTS) == 2
        (ROOT / "create-session").touch()
        wait(lambda s: s["route"]["type"] == "session" and s["editor"] is not None, "session composer")
        os.write(master, b"\x01\x0b")
        wait(lambda s: s["editor"]["text"] == "", "clear session draft")
        # The chip is still hidden by default (settings have not enabled it yet).
        hidden_session = wait(lambda s: s["editor"]["text"] == "", "clear session draft")
        assert not any(t == "AC" or t.startswith("AC ") for t in hidden_session["texts"])
        assert hidden_session["chip"]["x"] is None and not hidden_session.get("chipGeoms"), hidden_session.get("chipGeoms")
        session_prefix = "Please explain this implementation"
        session_paint = painted_count("1-5 insert")
        os.write(master, session_prefix.encode())
        wait(lambda s: s["editor"]["text"] == session_prefix, "session input")
        os.write(master, b"\x1bc")  # Alt+C (default trigger key)
        session_ready = wait(lambda s: any("↑↓ pick" in t for t in s["texts"]), "session candidate list")
        wait_painted("1-5 insert", session_paint, "session candidate footer paints")
        os.write(master, b"3")  # Digit 3 inserts candidate 3 at the caret
        wait(lambda s: s["editor"]["text"] == session_prefix + " to be safe", "digit insertion")
        os.write(master, b"\x01\x0b")
        wait(lambda s: s["editor"]["text"] == "", "clear for a short draft")
        os.write(master, b"Hi")
        wait(lambda s: s["editor"]["text"] == "Hi", "short prefix")
        os.write(master, b"\x1bc")  # Alt+C: short drafts are fine on demand
        wait(lambda s: any("↑↓ pick" in t for t in s["texts"]), "Alt+C request")
        os.write(master, b"\r")  # Enter inserts the pick (candidate 1)
        wait(lambda s: s["editor"]["text"] == "Hi and add regression tests", "Enter insertion")
        # Settings dialog: listed as /ac (alias of /autocomplete) in the
        # prompt's slash menu, opened via that command, rows painted, and one
        # edited field persisted to the plugin's options file (the original
        # options_before captured at start-up is restored in the finally).
        # "esc close"/"New value" are dialog-only: the slash popup itself lists
        # the command title, so the title is no dialog marker.
        dialog_paint = painted_count("esc close")
        rows_paint = painted_count("Context")
        value_paint = painted_count("New value")
        # Baseline BEFORE typing /ac: the popup paints the alias "/ac" plus the
        # command title, never the full "/autocomplete"; the typed editor echo
        # cannot paint that long title, and Enter is only sent after this wait,
        # so the dialog header (which shares the title) cannot false-positive.
        popup_paint = painted_count("Prompt completion settings")
        os.write(master, b"\x01\x0b")  # Clear: a slash command must start the draft
        wait(lambda s: s["editor"]["text"] == "", "clear for settings slash command")
        os.write(master, b"/ac")  # The button's own slash name (alias)
        wait_painted("Prompt completion settings", popup_paint, "slash menu lists the command")
        # Enter is the popup's accept key on this host.  Only Enter is tried:
        # a newline or tab sent while the dialog is already open would commit
        # the stale value or steal focus from the value input, so anything
        # else falls back to dispatching the registered command (the same
        # path the sidebar /ac button uses).
        os.write(master, b"\r")
        if not tree_within("esc close"):
            os.write(master, b"\x1b")  # Dismiss the popup
            (ROOT / "run-settings").touch()
        wait_painted("esc close", dialog_paint, "settings dialog paints")
        wait_painted("Context", rows_paint, "settings rows paint")
        wait_painted("New value", value_paint, "settings value box paints")
        pre_context = None
        try:
            pre_context = json.loads(options_before).get("contextChars") if options_before else None
        except (OSError, json.JSONDecodeError):
            pre_context = None
        context_target = 2500 if pre_context != 2500 else 3200
        # Walk down to the Context field instead of assuming a row index: the
        # card gains rows over time (Model / effort is the first row), and the
        # navigation wraps, so probe after each Down and stop at the target.
        selected = False
        for _ in range(6):
            os.write(master, b"\x1b[B")  # Down to the next field
            if tree_within("› Context", 1.5):
                selected = True
                break
        assert selected, "could not select the context field"
        # Picking a field leaves the value box empty (the row shows the
        # current value and its range), so no delete key is ever needed:
        # type the number and press Enter.  Wait for the typed value to land
        # first, because Enter commits whatever the input holds.
        os.write(master, str(context_target).encode())
        wait(lambda s: s["editor"] is not None and s["editor"]["text"] == str(context_target), "typed value reaches the value input")
        os.write(master, b"\r")  # Enter applies the value

        def persisted(_state=None):
            try:
                return json.loads(options_file.read_text()).get("contextChars") == context_target
            except (OSError, json.JSONDecodeError):
                return False

        wait(persisted, "settings persist to the user config")
        # Enable the footer AC chip (off by default) from the dialog, still
        # inside it: walk down probing the marker, Enter toggles it on, and
        # the chip appears immediately.
        chip_selected = False
        for _ in range(3):
            os.write(master, b"\x1b[B")  # Down to the next field
            if tree_within("› Footer AC chip", 1.5):
                chip_selected = True
                break
        assert chip_selected, "could not select the footer AC chip row"
        os.write(master, b"\r")  # Enter toggles the chip on
        wait(lambda s: any(t == "AC" or t.startswith("AC ") for t in s["texts"]), "AC chip appears after enabling")
        # Change the trigger key to alt+m: walk down probing the marker, type
        # the new chord into the focused value input, Enter applies it live.
        # alt+m (not alt+x) proves the settings-layer m guard: the final m must
        # type into the box instead of opening the model picker.
        trigger_selected = False
        for _ in range(2):
            os.write(master, b"\x1b[B")  # Down to the next field
            if tree_within("› Trigger key", 1.5):
                trigger_selected = True
                break
        assert trigger_selected, "could not select the trigger key row"
        os.write(master, b"alt+m")
        wait(lambda s: s["editor"] is not None and s["editor"]["text"] == "alt+m", "typed trigger reaches the value input")
        os.write(master, b"\r")  # Enter applies the trigger key

        def persisted_trigger(_state=None):
            try:
                return json.loads(options_file.read_text()).get("triggerKey") == "alt+m"
            except (OSError, json.JSONDecodeError):
                return False

        wait(persisted_trigger, "trigger key persists to the user config")
        os.write(master, b"\x1b")  # Escape closes the dialog
        wait(lambda s: not any("esc close" in t for t in s["texts"]) and any(t == "AC" or t.startswith("AC ") for t in s["texts"]), "chip intact after dialog closes")
        # The new trigger key works live, with no restart and no Alt+C restore
        # needed (later phases use mouse/slash, not trigger-key bytes).
        os.write(master, b"\x01\x0b")
        wait(lambda s: s["editor"]["text"] == "", "clear draft for new trigger key")
        os.write(master, b"Please improve this function")
        wait(lambda s: s["editor"]["text"] == "Please improve this function", "draft for new trigger key")
        os.write(master, b"\x1bm")  # Alt+M: the newly bound trigger key
        wait(lambda s: any("↑↓ pick" in t for t in s["texts"]), "candidate list via new trigger key")
        os.write(master, b"\x1b")
        wait(lambda s: not any("↑↓ pick" in t for t in s["texts"]), "Escape dismisses new-trigger list")
        # Key help dialog: run it the way a user does — the /ackeys slash
        # command. "this key help" is dialog-only text (the slash popup lists
        # the command's TITLE "Prompt completion keys", so that string can
        # never be used as a dialog marker).
        help_paint = painted_count("this key help")
        keyrow_paint = painted_count("picked candidate")
        # Same popup lesson as /ac: the popup paints the alias plus the title,
        # so baseline/wait on the title captured BEFORE typing /ackeys.
        popup2_paint = painted_count("Prompt completion keys")
        trigger_row_paint = painted_count("currently Alt+M")
        chip_row_paint = painted_count("left-click the AC chip")
        os.write(master, b"\x01\x0b")  # Clear: a slash command must start the draft
        wait(lambda s: s["editor"]["text"] == "", "clear for key help slash command")
        os.write(master, b"/ackeys")
        wait_painted("Prompt completion keys", popup2_paint, "slash menu lists the key help command")
        os.write(master, b"\r")  # Popup accept; fallback dispatch below
        if not tree_within("this key help"):
            os.write(master, b"\x1b")  # Dismiss the popup
            (ROOT / "run-keys").touch()
        wait_painted("this key help", help_paint, "key help dialog paints")
        wait_painted("picked candidate", keyrow_paint, "key help rows paint")
        # Dynamic rows: the formatted current trigger (Alt+M, set above) and
        # the chip left-click row (chip enabled earlier in this run).
        wait_painted("currently Alt+M", trigger_row_paint, "key help shows the current trigger key")
        wait_painted("left-click the AC chip", chip_row_paint, "key help shows the chip left-click row")
        os.write(master, b"\x1b")  # Escape closes the help
        wait(lambda s: not any("this key help" in t for t in s["texts"]), "key help closes")
        # Mouse phase (chip now enabled): the chip is a status indicator plus a button — the left
        # button asks for candidates exactly like the trigger key, the right button opens
        # the settings dialog.  SGR reports emulate what a terminal sends on a
        # click: their coordinates are 1-based while the element's own x/y are
        # absolute, so its first cell is (x+1, y+1).  The label is short ("AC"),
        # and the hit test targets whatever sits under the pointer, so click
        # the chip's leftmost cell — any wider offset lands on a neighbour.
        box = wait(lambda s: isinstance(s.get("chip"), dict) and s["chip"].get("x") is not None, "chip geometry")["chip"]
        cx = int(box["x"]) + 1
        cy = int(box["y"]) + 1
        # A preceding lone Escape must flush from the host's input parser before
        # an SGR report follows, or the two glue into one unknown key press.
        time.sleep(0.5)
        mouse_dialog_paint = painted_count("esc close")
        mouse_value_paint = painted_count("New value")
        os.write(master, ("\x1b[<2;%d;%dM\x1b[<2;%d;%dm" % (cx, cy, cx, cy)).encode())
        wait_painted("esc close", mouse_dialog_paint, "right-click opens the settings dialog")
        wait_painted("New value", mouse_value_paint, "mouse-opened dialog rows paint")
        os.write(master, b"\x1b")  # Escape closes the dialog
        wait(lambda s: not any("esc close" in t for t in s["texts"]), "mouse-opened dialog closes")
        # Same parser flush: the close Escape glues onto the click otherwise.
        time.sleep(0.5)
        draft = "Please improve this function"
        os.write(master, draft.encode())
        wait(lambda s: s["editor"]["text"] == draft, "draft for mouse click")
        # The candidate list changes the layout, so measure the chip again.
        box = wait(lambda s: isinstance(s.get("chip"), dict) and s["chip"].get("x") is not None, "chip geometry for left click")["chip"]
        cx = int(box["x"]) + 1
        cy = int(box["y"]) + 1
        left_requests = len(REQUESTS)
        list_paint = painted_count("1-5 insert")
        os.write(master, ("\x1b[<0;%d;%dM\x1b[<0;%d;%dm" % (cx, cy, cx, cy)).encode())
        wait(lambda s: len(REQUESTS) > left_requests, "left-click requests candidates")
        wait_painted("1-5 insert", list_paint, "left-click paints the candidate list")
        wait(lambda s: any("AC ✓" in t for t in s["texts"]), "chip ready after left click")
        after_left = wait(lambda s: any("AC" in t for t in s["texts"]), "chip intact after left click")
        assert not any("esc close" in t for t in after_left["texts"]), after_left["texts"]
        assert painted_count("Completing") == 0, "no waiting text above the prompt"
        assert painted_count("Completion:") == 0, "no failure text above the prompt"
        print(json.dumps({"ok": True, "requests": len(REQUESTS), "unicode_cursor": unicode_state["editor"]["cursor"], "artifacts": str(ROOT)}))
    finally:
        (ROOT / "terminal.log").write_bytes(output)
        (ROOT / "requests.json").write_text(json.dumps(REQUESTS, indent=2))
        if "options_before" in locals():
            if options_before is not None:
                options_file.write_text(options_before)
            else:
                options_file.unlink(missing_ok=True)
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
        os.close(master)
        provider.shutdown()


if __name__ == "__main__":
    main()
