"""The backend's part of the polargraph: writing text, and telling it the time.

The sun line is NOT here: the device works it out and draws it all day by itself
(arduino/esp32_polargraph, LIVE), so it doesn't depend on this process or on the WiFi.

Text does come from here (text_path.py turns it into points) and is streamed into the device's small
point queue with QUEUE_ADD, one batch at a time. A text is drawn as one unbroken line, the pen never
lifts between letters.

Flow control only trusts what the device says it has:

- `qacc` counts every point the device ever accepted. A batch is only sent once everything before it
  shows up there. If some didn't arrive (the device subscribes with QoS 0, and its queue can be full),
  sending goes back to the first one missing: points are neither lost nor sent twice.
- `qlen` is how many are still waiting in its queue, so `qacc - qlen` is how far the pen is.
- `qclr` counts the times the queue was emptied by something else (a halt, an emergency stop, a mode
  change, a jog...). If it goes up in the middle of a text, the text is over: whoever did that, through
  whatever control, meant it.
- `busy` says whether it's still moving.

Telemetry arrives once or twice a second and this loop looks more often, so nothing is decided from a
telemetry that was already there before the last batch went out (`last_seen` tells them apart).
"""
import asyncio
import time

import broker
from broker import registry
from logger import logger
import text_path

BATCH_SIZE = 10           # points per QUEUE_ADD, comfortably under the device's MQTT buffer
LOW_WATER = 20            # send more when its queue is down to this many
POLL_INTERVAL = 0.2
RESEND_AFTER = 3          # seconds without the points showing up in qacc before sending them again
STALL_TIMEOUT = 60        # seconds without the pen moving at all before giving up
CLOCK_INTERVAL = 60

_active_jobs: dict[str, asyncio.Task] = {}


class DrawingError(Exception):
    pass


async def send_clock():
    """The boards have no battery clock and the NUC may be the only one around that knows the date: tells
    it, every minute, to every online device that understands TIME. Runs for as long as the app does."""
    while True:
        for dev in list(registry.devices.values()):
            if dev["online"] and "TIME" in (dev["capabilities"].get("subscribes") or []):
                try:
                    broker.publish_command(dev["device_id"], "TIME", {"t": int(time.time())})
                except Exception as e:
                    logger.error(f"[clock] {dev['device_id']}: {e}")
        await asyncio.sleep(CLOCK_INTERVAL)


def cancel_job(device_id: str):
    """Stops the job and the device. Safe without a job running. Call it from an async route:
    Task.cancel() isn't safe to touch off the event loop's own thread."""
    task = _active_jobs.get(device_id)
    if task and not task.done():
        task.cancel()
    try:
        broker.publish_command(device_id, "HALT", {})
    except KeyError:
        pass


async def start_text_job(
    device_id: str,
    text: str,
    letter_height_mm: float = text_path.DEFAULT_LETTER_HEIGHT_MM,
    font: str = text_path.DEFAULT_FONT,
):
    """Writes `text` starting wherever the pen is now. Raises DrawingError (an HTTP error for the caller)
    when it can't start. Call it from an async route: it schedules a task on this event loop."""
    if not text or not text.strip():
        raise DrawingError("text must not be empty")
    if letter_height_mm <= 0:
        raise DrawingError("letter_height_mm must be > 0")

    dev = registry.devices.get(device_id)
    if not dev:
        raise DrawingError(f"unknown device {device_id}")
    if not dev.get("online"):
        raise DrawingError(f"{device_id} is offline")

    telemetry = dev.get("telemetry", {})
    if telemetry.get("qacc") is None:
        raise DrawingError(f"{device_id} runs a firmware that can't receive text this way, flash esp32_polargraph again")
    if telemetry.get("es"):
        raise DrawingError(f"{device_id} is in emergency stop")
    if telemetry.get("mode") != "test":
        raise DrawingError(f"{device_id} is not in Test mode")
    start_x, start_y = telemetry.get("x"), telemetry.get("y")
    if not telemetry.get("kn") or start_x is None or start_y is None:
        raise DrawingError(f"{device_id} doesn't know where it is, home it first")
    if telemetry.get("busy"):
        raise DrawingError(f"{device_id} is busy")

    existing = _active_jobs.get(device_id)
    if existing and not existing.done():
        raise DrawingError(f"{device_id} is already writing something")

    try:
        strokes = text_path.text_to_strokes_mm(
            text, start_x, start_y, letter_height_mm=letter_height_mm, font=font
        )
    except ValueError as e:
        raise DrawingError(f"bad text/font: {e}")

    # One flat list: the gaps between strokes are drawn too.
    points = [pt for stroke in strokes for pt in stroke]
    if not points:
        raise DrawingError("nothing to draw for that text")

    _active_jobs[device_id] = asyncio.create_task(_run_job(device_id, points))


async def _run_job(device_id: str, points: list[tuple[float, float]]):
    total = len(points)
    dev = registry.devices[device_id]
    start = dev["telemetry"]
    base = start["qacc"]
    clears = start.get("qclr")

    dev["job"] = {"kind": "text", "points": points, "sent": 0, "reached": 0, "total": total, "status": "running"}
    await registry.broadcast()

    sent = 0
    reached = 0
    sent_at = 0.0             # when the last batch went out (same clock as last_seen)
    alive_at = time.monotonic()
    last_pos = None

    try:
        while True:
            dev = registry.devices.get(device_id)
            if not dev or not dev.get("online"):
                raise DrawingError("device went offline")
            t = dev.get("telemetry", {})

            if t.get("qclr") != clears:
                logger.info(f"[drawing] {device_id} stopped from somewhere else")
                return

            # only a telemetry that came after the last batch says anything about it
            if (dev.get("last_seen") or 0) > sent_at:
                accepted = t.get("qacc", base) - base
                qlen = t.get("qlen", 0)

                if accepted > reached + qlen or (t.get("x"), t.get("y")) != last_pos:
                    alive_at = time.monotonic()
                last_pos = (t.get("x"), t.get("y"))
                reached = max(reached, min(total, accepted - qlen))

                if accepted >= total and qlen == 0 and not t.get("busy"):
                    reached = total
                    break

                arrived = accepted >= sent
                if not arrived and time.time() - sent_at > RESEND_AFTER:
                    logger.warning(f"[drawing] {device_id} only got {accepted} of {sent} points, sending the rest again")
                    sent = accepted
                    arrived = True
                if arrived and sent < total and qlen <= LOW_WATER:
                    batch = points[sent:sent + BATCH_SIZE]
                    broker.publish_command(device_id, "QUEUE_ADD", {"points": batch})
                    sent += len(batch)
                    sent_at = time.time()

            job = dev.get("job")
            if job and (job["sent"], job["reached"]) != (sent, reached):
                job["sent"], job["reached"] = sent, reached
                await registry.broadcast()

            if time.monotonic() - alive_at > STALL_TIMEOUT:
                raise DrawingError("it isn't moving any more")

            await asyncio.sleep(POLL_INTERVAL)

        job = dev.get("job")
        if job:
            job.update(sent=sent, reached=total, status="done")
            await registry.broadcast()
        await asyncio.sleep(1.0)  # let the page show the finished text for a moment

    except asyncio.CancelledError:
        logger.info(f"[drawing] {device_id} cancelled")
        raise
    except DrawingError as e:
        logger.error(f"[drawing] {device_id} failed: {e}")
    finally:
        dev = registry.devices.get(device_id)
        if dev is not None:
            dev["job"] = None
        _active_jobs.pop(device_id, None)
        await registry.broadcast()
