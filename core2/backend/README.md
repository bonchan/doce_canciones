# Doce Canciones — backend ("the brain")

FastAPI + MQTT service that tracks every device in the installation, keeps
an in-memory registry, and exposes it over REST and a websocket for the
dashboard.

- `topics.py` — the MQTT topic schema (announce / status / telemetry / cmd)
- `broker.py` — the MQTT client, the device registry, offline detection
- `routes.py` — REST endpoints, websocket, the `X-API-Key` check
- `firebase_pusher.py` — mirrors the registry to Firebase Realtime Database on an interval, for viewing installation status from outside the gallery
- `solar_path.py` — not used any more: the polargraph works out today's sun line by itself (`arduino/esp32_polargraph/polar_sun.h`). Kept for reference
- `text_path.py` — converts arbitrary text into pen strokes (Hershey single-stroke plotter fonts) in a polargraph's physical mm coordinates, anchored to wherever the gondola currently is, for the "write text" feature
- `drawing.py` — streams a text to a polargraph's point queue, and tells the time every minute to every device that understands `TIME`
- `main.py` — app assembly: creates the FastAPI app, wires up `routes.py`, and owns startup/shutdown (including the MQTT connect-retry loop and the Firebase pusher)

## Requirements

- Python 3.10+
- A running MQTT broker reachable from this machine (Mosquitto recommended:
  `sudo apt install mosquitto mosquitto-clients`)

## Setup

```
cd core2/backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env   # then fill in real values
```

## Configuration (`.env`)

| Variable        | Meaning                                                                 |
|-----------------|--------------------------------------------------------------------------|
| `MQTT_BROKER`   | broker hostname/IP                                                      |
| `MQTT_PORT`     | broker port (1883 default)                                              |
| `MQTT_USER` / `MQTT_PASS` | broker credentials                                             |
| `API_KEY`       | required `X-API-Key` header on all `POST /api/devices/...` endpoints    |
| `STALE_TIMEOUT` | seconds of silence before a device is force-marked offline (default 15) |
| `MQTT_RETRY_DELAY` | seconds between MQTT connect attempts if the broker isn't reachable (default 3) |
| `FIREBASE_CRED_PATH` | path (relative to `backend/`) to the Firebase Admin service account JSON — leave unset to disable Firebase sync |
| `FIREBASE_DATABASE_URL` | Firebase Realtime Database URL — leave unset to disable Firebase sync |
| `FIREBASE_INTERVAL_SECONDS` | how often the registry is pushed to Firebase (default 60) |

Never commit `.env` or any credentials file — both are already covered by
`backend/.gitignore`, including the Firebase service account JSON under
`firebase/`.

## Running locally

```
uvicorn main:app --reload

uvicorn main:app --host 0.0.0.0 --port 8000 --reload

```

## Running in production on the NUC (Ubuntu)

Everything is set up by one script, run once from the checkout as your normal user:

```
git clone git@github.com:bonchan/doce_canciones.git ~/doce_canciones   # or wherever
bash ~/doce_canciones/core2/scripts/install.sh
```

It installs the packages (Python, Node + pnpm, mosquitto, avahi), builds the webapp, and installs these
systemd units (templates in `core2/scripts/`):

| unit | what |
|------|------|
| `doce-brain` | this backend **and** the built webapp, on port 8000, listening on IPv4 and IPv6 |
| `doce-files` | `file_server/server.py` on port 8090 |
| `doce-watchdog.timer` | every minute runs `scripts/watchdog.sh`: restarts whatever stopped answering |
| `doce-update` | started by the System tab's Update button: git pull, rebuild, restart |

Open the webapp from any computer at `http://<nuc-name>.local:8000` (or its IPv4 / `[IPv6]` address).
The System tab shows the NUC's health, the services, the watchdog, and updates.

Updating: the System tab's **Update** button, or by hand `git pull && bash core2/scripts/update.sh`.
The NUC must be able to `git fetch` without typing a password (an SSH key without passphrase, or an
https clone). Commits that only touch other folders of the repo are just pulled, nothing restarts.

Logs: `journalctl -u doce-brain -f` (also `doce-files`, `doce-watchdog`, `doce-update`); the watchdog's
restarts also go to `~/doce_canciones_data/logs/watchdog.log`. To stop the watchdog from restarting
things while you work on the NUC by hand: `touch ~/doce_canciones_data/watchdog.pause` (delete it after).

## How the restart actually works

Two different failure modes, handled two different ways:

- **MQTT broker blips** (wifi drop, broker restart, network hiccup) — handled
  inside the running process. `broker.py` calls `client.loop_start()`, which
  runs paho's own network thread and reconnects automatically with backoff.
  The Python process itself never dies for this.

- **The Python process itself dies** (unhandled exception, OOM kill, someone
  closes the terminal, server reboot) — this is what `Restart=always` in the
  systemd unit handles (and `scripts/watchdog.sh` catches a process that is alive but hung). Systemd notices the process exited and relaunches it
  after `RestartSec`, indefinitely, and `WantedBy=multi-user.target` means it
  also starts automatically on boot — no manual step after a power cycle.

**MQTT connect itself doesn't take the app down.** `main.py` starts the MQTT
connect as a background task (`_connect_with_retry`) instead of awaiting it
during startup — so if the broker isn't reachable yet (e.g. mosquitto hasn't
finished starting, or it restarts later), the FastAPI app still comes up and
serves `/api/devices` and the dashboard normally, just with an empty/stale
registry until MQTT connects. It retries every `MQTT_RETRY_DELAY` seconds,
forever, logging each failed attempt. The `After=mosquitto.service` line in
the unit file above still helps reduce how often that race happens when both
run on the same box, but it's no longer required for the app to start.

## Polargraph

Today's sun line is drawn by the device alone, in its LIVE mode. The location, speeds, waits and geometry
are its settings (`SET`, published on `.../config`), set from its page. All the backend does for it is send
the time every minute (`TIME {t}`), since the board has no battery clock and there may be no internet.
Modes, commands and telemetry are listed at the top of `arduino/esp32_polargraph/esp32_polargraph.ino`.

`POST /api/devices/{device_id}/draw/text` writes a text starting wherever the pen is. Query params: `text`
(required), `letter_height_mm` (default 30), `font` (default `"cursive"`, any Hershey font). The device has
to be online, in Test mode, homed and still, else it answers 409. It's drawn as one unbroken line.
`POST /api/devices/{device_id}/draw/cancel` stops it (it also sends `HALT`).

Progress is in `dev["job"]`, in the normal `/ws/state` broadcast: `{"kind": "text", "points": [[x,y],...],
"sent": N, "reached": M, "total": T, "status": "running"|"done"}`, and `null` when there's none. Points are
sent in small batches, and the next one only goes when the device's count of accepted points (`qacc`) shows
it got everything before: see the top of `drawing.py`.

## Known gaps / not yet implemented

- No persistence — the registry is in-memory only, a restart forgets every
  device until it re-announces.
