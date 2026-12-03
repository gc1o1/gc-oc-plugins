#!/usr/bin/env python3
"""Real V2 draft/opt-in regression. No real provider or prompt submission.

Usage: python3 tests/runtime-pty.py /absolute/raw/v2-binary
Set TMPDIR to an approved scratch directory. Isolates HOME, XDG, storage and
ladder; cleans up on success and retains failure artifacts for debugging.
"""
import fcntl
import json
import os
from pathlib import Path
import pty
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import time

PLUGIN = Path(__file__).resolve().parents[1]


def main():
    binary = Path(sys.argv[1])
    assert binary.is_absolute() and binary.is_file()
    # Require a raw executable, never a shell wrapper (even through a symlink).
    with binary.open("rb") as stream:
        assert stream.read(4) == b"\x7fELF", "pass the raw ELF binary, not a wrapper"
    scratch = Path(tempfile.gettempdir()) / "opencode"
    scratch.mkdir(parents=True, exist_ok=True)
    root = Path(tempfile.mkdtemp(prefix="fav-models-pty-", dir=scratch))
    config = root / "config/opencode"
    config.mkdir(parents=True)
    home = root / "home"
    home.mkdir()
    state = root / "probe-state.json"
    probe = root / "probe"
    probe.mkdir()
    (probe / "package.json").write_text(json.dumps({
        "name": "fav-models-probe", "type": "module", "main": "index.js",
        "exports": {".": "./index.js", "./tui": "./tui.js"},
    }))
    (probe / "index.js").write_text('export default {id:"fav-models-probe",setup(){}}')
    (probe / "tui.js").write_text('''
import {writeFileSync,existsSync,unlinkSync} from "node:fs";
import {FavModelsRpc} from ''' + json.dumps(str(PLUGIN / "control.js")) + ''';
export default {id:"fav-models-probe",setup(ctx){
 let busy=false;
 const timer=setInterval(async()=>{
  if(busy)return; busy=true;
  try{
   const reset=''' + json.dumps(str(root / "go-home")) + ''';
   if(existsSync(reset)){unlinkSync(reset);ctx.ui.router.navigate({type:"home"})}
   const route=ctx.ui.router.current(),e=ctx.renderer.currentFocusedEditor;
   const texts=[],stack=[ctx.renderer.root];let count=0;
   while(stack.length&&count++<5000){const r=stack.pop();if(!r)continue;
    if(r.plainText)texts.push(r.plainText);try{stack.push(...r.getChildren())}catch{}}
   let status=null;
   if(route.type==="session")status=await ctx.client.rpc(FavModelsRpc).status({sessionID:route.sessionID});
   writeFileSync(''' + json.dumps(str(state)) + ''',JSON.stringify({route,texts,status,model:ctx.ui.model.current(),
    editor:e?{text:e.plainText,cursor:e.cursorOffset,traits:e.traits,
     expanded:typeof e.getClipboardText==="function"?e.getClipboardText(e.plainText):e.plainText}:null}));
  }catch(e){writeFileSync(''' + json.dumps(str(root / "probe-error.txt")) + ''',String(e?.stack||e))}
  finally{busy=false}
 },50);return()=>clearInterval(timer);
}};
''')
    ladder = config / "fav-models/ladder.json"
    ladder.parent.mkdir()
    ladder.write_text(json.dumps({"version": 1, "cursor": 0, "entries": [
        {"label": "test-first", "providerID": "test", "modelID": "first"},
        {"label": "test-second", "providerID": "test", "modelID": "second"},
    ]}))
    (config / "opencode.json").write_text(json.dumps({
        "model": "test/first", "small_model": "test/first",
        "plugins": [str(PLUGIN), str(probe)],
        "providers": {"test": {
            "name": "Test", "env": ["FAV_MODELS_TEST_KEY"],
            "package": "@opencode/ai/providers/openai-compatible",
            "settings": {"baseURL": "http://127.0.0.1:9/v1"},
            "models": {name: {"name": name, "limit": {"context": 8192, "output": 256}}
                       for name in ["first", "second"]},
        }},
    }))
    (config / "cli.json").write_text(json.dumps({"animations": False}))
    env = dict(os.environ, HOME=str(home), XDG_CONFIG_HOME=str(root / "config"),
               XDG_DATA_HOME=str(root / "data"), XDG_STATE_HOME=str(root / "state"),
               XDG_CACHE_HOME=str(root / "cache"), OPENCODE_DISABLE_AUTOUPDATE="1",
               OPENCODE_DISABLE_CHANNEL_DB="1", FAV_MODELS_TEST_KEY="local-test-only",
               FAV_MODELS_LADDER=str(ladder), TERM="xterm-256color")
    for key in ["OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT",
                "OPENCODE_DATA_DIR", "OPENCODE_STATE_DIR", "OPENCODE_CACHE_DIR"]:
        env.pop(key, None)
    master, slave = pty.openpty()
    fcntl.ioctl(slave, 0x5414, struct.pack("HHHH", 38, 120, 0, 0))
    process = subprocess.Popen([str(binary), "--standalone", "--log-level", "debug"],
                               cwd=root, env=env, stdin=slave, stdout=slave,
                               stderr=slave, start_new_session=True)
    os.close(slave)
    output = bytearray()

    def pump():
        if select.select([master], [], [], 0.05)[0]:
            try:
                data = os.read(master, 65536)
            except OSError:
                return
            output.extend(data)
            if b"\x1b[6n" in data:
                os.write(master, b"\x1b[1;1R")
            if b"\x1b[c" in data:
                os.write(master, b"\x1b[?1;2c")

    def wait(predicate, description, timeout=20):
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
                raise AssertionError(f"V2 exited {process.returncode}: {description}")
        raise AssertionError(f"Timed out: {description}; last state: " +
                             (state.read_text() if state.exists() else "none"))

    def painted(text):
        return lambda s: any(text in item for item in s["texts"])

    def focused_home(s):
        return s["route"]["type"] == "home" and s["editor"] is not None and s["editor"]["traits"].get("role") == "prompt"

    try:
        wait(focused_home, "home prompt")
        for index, action in enumerate(["manual", "auto-escape", "auto-rung"]):
            if index:
                (root / "go-home").touch()
                wait(focused_home, "new home screen")
            draft = f"Unsent draft {index}: preserve this text"
            os.write(master, draft.encode())
            wait(lambda s: s["editor"] and s["editor"]["text"] == draft, "typed draft")
            pasted = "\n".join(f"Pasted source line {line}" for line in range(20))
            os.write(master, b"\x1b[200~" + pasted.encode() + b"\x1b[201~")
            before = wait(lambda s: s["editor"] and pasted in s["editor"]["expanded"], "pasted content")
            draft = before["editor"]["text"]
            expanded = before["editor"]["expanded"]
            cursor = before["editor"]["cursor"]
            os.write(master, b"\x1bOR")  # F3
            wait(painted("Automatic switching: OFF"), "F3 initially off")
            if action != "manual":
                os.write(master, b"a")
                wait(painted("Allow automatic switching"), "candidate picker")
                if action == "auto-escape":
                    os.write(master, b" ")  # first candidate; later run remembers it
                os.write(master, b"\r")
                wait(painted("Automatic switching: ON"), "staged opt-in")
            os.write(master, b"\x1b" if action == "auto-escape" else b"2")
            current = wait(lambda s: s["route"]["type"] == "session" and s["editor"] and s["editor"]["text"] == draft,
                           f"{action} restored draft")
            assert current["status"]["enabled"] == (action != "manual"), current
            assert current["model"]["modelID"] == ("second" if action == "manual" else "first"), current
            assert current["editor"]["expanded"] == expanded, "full pasted content must survive, not just its marker"
            assert current["editor"]["cursor"] == cursor, "draft cursor must survive"
            if action == "manual":
                os.write(master, b"\x1bOR")
                wait(painted("Automatic switching: OFF"), "existing session picker")
                os.write(master, b"a")
                wait(painted("Allow automatic switching"), "existing session candidates")
                os.write(master, b" \r")
                wait(lambda s: s["status"] and s["status"]["enabled"] and s["model"]["modelID"] == "first", "existing session starts first candidate")
                wait(painted("Automatic switching: ON"), "existing session picker reopened")
                os.write(master, b"\x1b")
                wait(lambda s: s["route"]["type"] == "session" and s["editor"] is not None, "existing composer restored")
        print("PASS: real V2 existing/home opt-in starts first candidate and preserves drafts")
    finally:
        (root / "terminal.log").write_bytes(output)
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
        os.close(master)
        if sys.exc_info()[0]:
            print(f"Failure artifacts: {root}", file=sys.stderr)
        else:
            shutil.rmtree(root)


if __name__ == "__main__":
    main()
