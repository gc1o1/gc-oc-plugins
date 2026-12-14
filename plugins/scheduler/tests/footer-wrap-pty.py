#!/usr/bin/env python3
"""Real-V2 smoke test: the schedule picker's footer wraps, showing every hint.

Usage: python3 tests/footer-wrap-pty.py /absolute/path/to/v2-binary

Runs the host in a scratch HOME/XDG tree with the plugin plus a probe plugin.
The probe seeds one MANUAL schedule through the plugin's own `sched` RPC,
dispatches `sched.open`, and records the rendered element tree, so the test
can assert that an 80-column picker paints every footer hint (including the
last one, "↑/↓ move") without the old "…" drop marker.  No real config, state,
session or model call is touched.  Artifacts stay under the temp directory.
"""
import fcntl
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
import time

PLUGIN = Path(__file__).resolve().parents[1]
SCRATCH = Path(tempfile.gettempdir()) / "opencode"
SCRATCH.mkdir(parents=True, exist_ok=True)
ROOT = Path(tempfile.mkdtemp(prefix="scheduler-footer-pty-", dir=SCRATCH))
STATE = ROOT / "state.json"

# The footer hints the picker advertises at an 80-column terminal.
HINTS = [
    "enter actions",
    "n new",
    "m model",
    "x purge done",
    "d disable/enable",
    "D delete",
    "h hist",
    "c clear",
    "↑/↓ move",
]


def main():
    binary = Path(sys.argv[1])
    assert binary.is_absolute() and binary.is_file()
    config = ROOT / "config/opencode"
    config.mkdir(parents=True)
    probe = ROOT / "probe"
    probe.mkdir()
    (probe / "package.json").write_text(json.dumps({
        "name": "scheduler-footer-probe", "type": "module",
        "main": "index.js", "exports": {".": "./index.js", "./tui": "./tui.js"},
    }))
    (probe / "index.js").write_text('export default {id:"scheduler-footer-probe",setup(){}}')
    (probe / "tui.js").write_text('''
import {writeFileSync} from "node:fs";
import {SchedRpc} from ''' + json.dumps(str(PLUGIN / "shared.js")) + ''';
export default {id:"scheduler-footer-probe",setup(ctx){
 let seeded=false; let dispatched=false; let ticks=0; let preSeed=null; let locNow=null;
 const errs={};
 const timer=setInterval(async()=>{
  ticks++;
  try{
   if(!seeded && preSeed){
    const rpc=ctx.client.rpc(SchedRpc);
    await rpc.add({sessionID:"ses_probe",prompt:"Alert emails",when:"MANUAL"});
    seeded=true;
   }
   if(seeded && !dispatched){
    const list=ctx.keymap.commands()??[];
    errs.cmds=list.map(c=>String(c.id)+"="+String(c.title)).join("|").slice(0,2000);
    const hit=list.find(c=>c.id==="sched.open")||list.find(c=>c.title==="Scheduled prompts");
    if(hit){ctx.keymap.dispatch(hit.id);dispatched=true}
    else errs.dispatch="no sched.open command";
   }
   const texts=[]; const nodes=[];
   const stack=[ctx.renderer.root]; let n=0;
   while(stack.length && n++<20000){
    const r=stack.pop(); if(!r)continue;
    if(r.plainText!==undefined && r.plainText!==null){
     const t=String(r.plainText); texts.push(t);
     let box={x:null,y:null,w:null,h:null};
     try{box={x:r.x,y:r.y,w:r.width,h:r.height}}catch{}
     nodes.push({t,...box});
     try{if(r.id==="prompt.footer.location")locNow={x:r.x,y:r.y}}catch{}
    }
    try{stack.push(...r.getChildren())}catch{}
   }
   if(!seeded && !preSeed && locNow)preSeed={x:locNow.x,y:locNow.y,emptyOnRow:nodes.filter(nd=>nd.t===""&&nd.y===locNow.y).length,badgeTexts:nodes.filter(nd=>nd.t.indexOf("⏱")===0).map(nd=>nd.t)};
   writeFileSync(''' + json.dumps(str(STATE)) + ''',JSON.stringify({ticks,seeded,dispatched,errs,texts,nodes,preSeed,locNow}));
  }catch(e){errs.last=String(e&&e.message||e)}
 },100);
 return ()=>{clearInterval(timer)};
}};
''')
    (config / "opencode.json").write_text(json.dumps({
        "model": "test/fast", "small_model": "test/fast",
        "plugins": [{"package": str(PLUGIN), "options": {}}, str(probe)],
        "providers": {"test": {
            "name": "Test", "env": ["SCHED_FOOTER_TEST_KEY"],
            "package": "@opencode/ai/providers/openai-compatible",
            "settings": {"baseURL": "http://127.0.0.1:9/v1"},
            "models": {"fast": {"name": "Fast", "limit": {"context": 8192, "output": 256}}},
        }},
    }))
    (config / "cli.json").write_text(json.dumps({"animations": False}))
    env = dict(os.environ, HOME=str(ROOT),
               XDG_CONFIG_HOME=str(ROOT / "config"), XDG_DATA_HOME=str(ROOT / "data"),
               XDG_CACHE_HOME=str(ROOT / "cache"), XDG_STATE_HOME=str(ROOT / "state"),
               OPENCODE_DISABLE_AUTOUPDATE="1", OPENCODE_DISABLE_CHANNEL_DB="1",
               SCHED_FOOTER_TEST_KEY="local-test-only", TERM="xterm-256color")
    for key in ["OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT"]:
        env.pop(key, None)
    master, slave = pty.openpty()
    fcntl.ioctl(slave, 0x5414, struct.pack("HHHH", 30, 80, 0, 0))
    process = subprocess.Popen([str(binary), "--standalone", "--log-level", "debug"],
                               cwd=ROOT, env=env, stdin=slave, stdout=slave, stderr=slave,
                               start_new_session=True)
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

    def wait(predicate, description, timeout=30):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            pump()
            try:
                current = json.loads(STATE.read_text())
                if predicate(current):
                    return current
            except (FileNotFoundError, json.JSONDecodeError):
                pass
            if process.poll() is not None:
                raise AssertionError(f"V2 exited with {process.returncode}: {description}")
        raise AssertionError("Timed out: " + description + "; last state: "
                             + (STATE.read_text() if STATE.exists() else "none"))

    def painted_count(marker):
        stream = re.sub(rb"\x1b\[[0-9;?]*[a-zA-Z]", b"", bytes(output))
        stream = re.sub(rb"\x1b\][^\x07]*\x07", b"", stream)
        return stream.count(marker.encode())

    try:
        # Empty-badge geometry (real plugin, before seeding any schedule):
        # with nothing scheduled the badge slot renders null, so no empty
        # text node sits on the footer-location row and the built-in
        # location text is not shifted right by a phantom badge.
        pre = wait(lambda s: s.get("preSeed"), "pre-seed footer geometry")
        assert pre["preSeed"]["emptyOnRow"] == 0, pre["preSeed"]
        assert not pre["preSeed"]["badgeTexts"], pre["preSeed"]
        shown = wait(lambda s: s.get("locNow") and any(n["t"].startswith("⏱") for n in s["nodes"]),
                      "shown badge footer geometry")
        assert shown["locNow"]["x"] > pre["preSeed"]["x"], (pre["preSeed"], shown["locNow"])
        wait(lambda s: s["dispatched"], "sched.open dispatch")
        state = wait(lambda s: all(any(n["t"] == hint for n in s["nodes"]) for hint in HINTS),
                     "picker footer hints in the element tree")
        nodes = state["nodes"]
        hint_nodes = {n["t"]: n for n in nodes if n["t"] in HINTS}
        rows = sorted({n["y"] for n in hint_nodes.values()})
        assert len(rows) > 1, hint_nodes
        assert all(n["h"] is not None and n["h"] >= 1 for n in hint_nodes.values()), hint_nodes
        assert sorted(hint_nodes) == sorted(HINTS), hint_nodes
        assert all(sum(1 for n in nodes if n["t"] == hint) == 1 for hint in HINTS), (
            [n for n in nodes if n["t"] in HINTS])
        # The old footer put its "…" drop marker on the hint row itself; the
        # wrapped footer has no text on any footer row except the hints.
        stray = [n for n in nodes if n["t"] == "…" and n["y"] in rows]
        assert not stray, stray
        # Painted, not merely mounted.
        until = time.monotonic() + 10
        missing = list(HINTS)
        while missing and time.monotonic() < until:
            pump()
            missing = [hint for hint in HINTS if painted_count(hint) == 0]
        assert not missing, f"never painted: {missing}"
        print(json.dumps({
            "ok": True,
            "rows": rows,
            "hints": HINTS,
            "artifacts": str(ROOT),
        }))
    finally:
        (ROOT / "terminal.log").write_bytes(output)
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
        os.close(master)


if __name__ == "__main__":
    main()
