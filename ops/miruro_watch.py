#!/usr/bin/env python3
"""Telegram alerts for the Miruro addon on the Oracle VM.

Runs every 5 minutes from miruro-watch.timer. Two sources:

1. The addon's own alert lines in `docker logs miruro-addon`:
       [<iso time>] [WARN] ALERT <kind>: <summary>
       [<iso time>] [INFO] RECOVERED <kind>: <summary>
       [<iso time>] [INFO] NOTICE <kind>: <summary>
2. A daily end-to-end smoke test (scripts/smoke.js against the public URL).
   A failure is confirmed by a second run 15 minutes later; while it keeps
   failing it reruns hourly until it passes.

Container down and restart loops are already covered by oracle-health-notify.
Telegram credentials come from /etc/bandwidth-watch.env, like the other
Oracle notifiers. Messages never include URLs or tokens.
"""

import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

STATE_FILE = Path(os.environ.get("MIRURO_WATCH_STATE", "/var/lib/miruro-watch/state.json"))
CONTAINER = os.environ.get("MIRURO_CONTAINER", "miruro-addon")
REPO = Path(os.environ.get("MIRURO_REPO", "/opt/miruro-stremio"))
STACK_ENV = Path(os.environ.get("MIRURO_STACK_ENV", "/opt/usenet-stack/.env"))

SMOKE_HOUR_UTC = 14            # daily run at or after this hour
SMOKE_CONFIRM_SECONDS = 15 * 60
SMOKE_RETRY_SECONDS = 60 * 60
SMOKE_TIMEOUT_SECONDS = 600
REMINDER_SECONDS = 6 * 60 * 60
MAX_TELEGRAM_TEXT = 3500
FIRST_RUN_LOOKBACK_SECONDS = 15 * 60

ALERT_ICON = "❌"
REMINDER_ICON = "\U0001f501"
RECOVERED_ICON = "✅"
NOTICE_ICON = "ℹ️"

LINE = re.compile(
    r"^\[(?P<at>[^\]]+)\] \[(?P<level>WARN|INFO)\] "
    r"(?P<type>ALERT|RECOVERED|NOTICE) (?P<kind>[a-z][a-z0-9-]*): (?P<summary>.+?)(?: \{.*)?$"
)
URLISH = re.compile(r"(?:https?://|/(?:play|hls)/)\S*", re.IGNORECASE)


def clean(text, limit=300):
    """One line, no URLs or signed paths, bounded length."""
    text = URLISH.sub("<url>", " ".join(str(text).split()))
    return text if len(text) <= limit else text[: limit - 3] + "..."


def parse_lines(output):
    events = []
    for raw in output.splitlines():
        match = LINE.match(raw.strip())
        if match:
            events.append({
                "type": match["type"],
                "kind": match["kind"],
                # The catalog scan reports several results at once.
                "summary": clean(match["summary"], 700 if match["kind"] == "id-audit" else 300),
            })
    return events


def evaluate_events(active, events, now, restarted):
    """Apply addon alert lines. Returns (next active map, messages)."""
    active = {kind: dict(entry) for kind, entry in active.items()}
    messages = []
    if restarted and active:
        # The addon keeps alert state in memory; after a restart it will
        # report again if the problem is still there.
        for kind in sorted(active):
            messages.append(f"Miruro restarted. The previous {kind} alert reset. Recovery is unconfirmed.")
        active = {}
    for event in events:
        kind, summary = event["kind"], event["summary"]
        if event["type"] == "ALERT":
            if kind not in active:
                messages.append(f"{ALERT_ICON} Miruro alert ({kind}): {summary}")
                active[kind] = {"since": now, "last_alert_at": now, "summary": summary}
            else:
                active[kind]["summary"] = summary
        elif event["type"] == "RECOVERED":
            if kind in active:
                messages.append(f"{RECOVERED_ICON} Miruro recovered ({kind}): {summary}")
                del active[kind]
        elif kind in ("id-audit", "no-sources"):
            messages.append("Miruro\n" + summary.replace(" | ", "\n\n"))
        else:
            messages.append(f"{NOTICE_ICON} Miruro ({kind}): {summary}")
    for kind in sorted(active):
        entry = active[kind]
        if now - entry["last_alert_at"] >= REMINDER_SECONDS:
            hours = int((now - entry["since"]) // 3600)
            messages.append(f"{REMINDER_ICON} Miruro reminder ({kind}): still active after "
                            f"{hours} h. {entry['summary']}")
            entry["last_alert_at"] = now
    return active, messages


def smoke_due(smoke, now):
    """Return True when the smoke test should run now."""
    status = smoke.get("status", "ok")
    last = smoke.get("last_run_at", 0)
    if status == "suspect":
        return now - last >= SMOKE_CONFIRM_SECONDS
    if status == "failing":
        return now - last >= SMOKE_RETRY_SECONDS
    today = datetime.fromtimestamp(now, timezone.utc)
    ran = datetime.fromtimestamp(last, timezone.utc) if last else None
    return today.hour >= SMOKE_HOUR_UTC and (ran is None or ran.date() < today.date())


def evaluate_smoke(smoke, passed, failures, now):
    """Advance the smoke state machine. Returns (next smoke state, messages)."""
    smoke = dict(smoke)
    status = smoke.get("status", "ok")
    smoke["last_run_at"] = now
    messages = []
    if passed:
        if status == "failing":
            messages.append(f"{RECOVERED_ICON} Miruro recovered (smoke-test): the daily end-to-end check passes again.")
        smoke.update(status="ok", failures=[])
        return smoke, messages
    if status == "ok":
        smoke.update(status="suspect", failures=failures)
    elif status == "suspect":
        listed = "; ".join(failures[:5]) or "no detail"
        more = f" (+{len(failures) - 5} more)" if len(failures) > 5 else ""
        messages.append(f"Miruro alert. Two end-to-end test runs failed. Latest failures include {listed}{more}")
        smoke.update(status="failing", failures=failures, since=now)
    else:
        smoke["failures"] = failures
    return smoke, messages


def public_url():
    for raw in STACK_ENV.read_text(encoding="utf-8").splitlines():
        key, _, value = raw.partition("=")
        if key.strip() == "MIRURO_PUBLIC_URL":
            return value.strip().strip("'\"")
    raise RuntimeError("MIRURO_PUBLIC_URL not found")


def run_smoke():
    try:
        result = subprocess.run(
            ["node", str(REPO / "scripts" / "smoke.js"), public_url()],
            capture_output=True, text=True, timeout=SMOKE_TIMEOUT_SECONDS, cwd=REPO,
        )
    except subprocess.TimeoutExpired:
        return False, ["smoke test timed out after 10 min"]
    output = result.stdout + result.stderr
    failures = [clean(line.split("FAIL", 1)[1], 120) for line in output.splitlines()
                if line.lstrip().startswith("FAIL")]
    if result.returncode != 0 and not failures:
        failures = [clean(output.strip().splitlines()[-1] if output.strip() else "exited with an error", 120)]
    return result.returncode == 0, failures


def container_started_at():
    out = subprocess.run(
        ["docker", "inspect", "-f", "{{.State.StartedAt}}", CONTAINER],
        capture_output=True, text=True, timeout=30, check=True,
    )
    return out.stdout.strip()


def container_logs(since):
    out = subprocess.run(
        ["docker", "logs", "--since", str(int(since)), CONTAINER],
        capture_output=True, text=True, timeout=60, check=True,
    )
    return out.stdout + out.stderr


def load_state():
    try:
        with STATE_FILE.open(encoding="utf-8") as handle:
            return json.load(handle)
    except FileNotFoundError:
        return {}


def save_state(state):
    STATE_FILE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=STATE_FILE.parent, delete=False) as tmp:
        json.dump(state, tmp, sort_keys=True)
        tmp.flush()
        os.fsync(tmp.fileno())
        path = Path(tmp.name)
    os.replace(path, STATE_FILE)


def send_telegram(message):
    if os.environ.get("MIRURO_WATCH_DRY_RUN"):
        print(f"[dry run] {message}")
        return
    token = os.environ["TELEGRAM_BOT_TOKEN"]
    chat_id = os.environ["TELEGRAM_CHAT_ID"]
    data = urllib.parse.urlencode({"chat_id": chat_id, "text": message}).encode()
    request = urllib.request.Request(f"https://api.telegram.org/bot{token}/sendMessage", data=data)
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            if not json.load(response).get("ok"):
                raise RuntimeError("Telegram rejected the notification")
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"Telegram returned HTTP {error.code}") from None


def flush(state):
    pending = state.setdefault("pending", [])
    sent = 0
    while pending:
        chunk, length = [], 0
        for message in pending:
            extra = len(message) + bool(chunk)
            if chunk and length + extra > MAX_TELEGRAM_TEXT:
                break
            chunk.append(message)
            length += extra
        send_telegram("\n".join(chunk))
        del pending[: len(chunk)]
        sent += len(chunk)
        save_state(state)
    return sent


def main():
    state = load_state()
    now = time.time()
    messages = []

    try:
        started = container_started_at()
        since = state.get("logs_since", now - FIRST_RUN_LOOKBACK_SECONDS)
        restarted = bool(state.get("started_at")) and started != state.get("started_at")
        events = parse_lines(container_logs(since))
        state["active"], found = evaluate_events(state.get("active", {}), events, now, restarted)
        messages += found
        state["started_at"] = started
        state["logs_since"] = now
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError) as error:
        print(f"Addon log inspection unavailable: {type(error).__name__}", file=sys.stderr)

    smoke = state.get("smoke", {})
    if smoke_due(smoke, now) or "--smoke-now" in sys.argv:
        try:
            passed, failures = run_smoke()
        except (OSError, RuntimeError) as error:
            passed, failures = False, [f"could not run: {type(error).__name__}"]
        state["smoke"], found = evaluate_smoke(smoke, passed, failures, now)
        messages += found
        print(f"Smoke test {'passed' if passed else 'failed'} ({len(failures)} failure(s))")

    state["pending"] = state.get("pending", []) + messages
    save_state(state)
    sent = flush(state)
    print(f"Active alerts: {sorted(state.get('active', {}))}; sent {sent} message(s)")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:  # pragma: no cover
        print(f"Miruro watch failed: {type(error).__name__}", file=sys.stderr)
        sys.exit(1)
