#!/bin/bash
# Health policy shared by the Pi controller and host-independent tests.
health_policy() {
  local mode=$1 code=$2 body=$3 pid=$4 dial=$5 name=$6
  "${CASTIT_NODE:-/usr/bin/node}" --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { resolve } from "node:path";
    import { pathToFileURL } from "node:url";
    const [helper, mode, code, pid, dial, name] = process.argv.slice(1);
    const { LOUNGE_STATE } = await import(pathToFileURL(resolve(helper, "../src/lifecycle/lounge-state.mjs")));
    let h;
    try { h = JSON.parse(readFileSync(0, "utf8")); } catch {}
    const state = Object.values(LOUNGE_STATE).includes(h?.lounge?.state) ? h.lounge.state : null;
    const ready = /^[1-5][0-9]{2}$/.test(code) && /^[1-9][0-9]*$/.test(pid)
      && h?.ok === true && h.name === name && h.pid === Number(pid)
      && typeof h.instance === "string" && h.instance.length > 0;
    if (mode === "summary") {
      const retryAt = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(h?.lounge?.retryAt ?? "")
        ? h.lounge.retryAt : null;
      const receiver = typeof h?.receiver === "string" && /^[a-z]{1,16}$/.test(h.receiver) ? h.receiver : null;
      console.log(JSON.stringify({ "lounge.state": state, retryAt, receiver }));
    } else if (mode === "ready" && ready) {
      console.log(state ?? "unknown");
    } else if (mode === "healthy" && ready && code === "200" && state === LOUNGE_STATE.CONNECTED && dial === "yes") {
      console.log(`${name} healthy: PID ${h.pid}, receiver ${h.receiver}, player ${h.player}`);
    } else process.exitCode = 1;
  ' "${BASH_SOURCE[0]}" "$mode" "$code" "$pid" "$dial" "$name" <<< "$body"
}

should_restart_on_start() { ! health_policy ready "$1" "$2" "$3" no "$4" >/dev/null; }
