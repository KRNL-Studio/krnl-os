"""Listen for the server's native live-query invalidation using Node's WebSocket."""

from contextlib import contextmanager
import json
from pathlib import Path
from queue import Empty, Queue
import subprocess
from threading import Thread

from support import Failure, require


@contextmanager
def subscription(core, topic, table, timeout):
    config = {
        "port": core.port, "topic": topic, "table": table,
        "pass": core.request("POST", "/api/realtime-token")["pass"]["token"],
        "timeout": int(timeout * 1000),
    }
    events = Queue()
    cmd = ["node", Path(__file__).with_name("live.mjs")]
    with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as process:
        def listen():
            with process.stdout:
                for line in process.stdout:
                    events.put(line.strip())
                events.put(None)

        reader = Thread(target=listen, daemon=True)
        reader.start()

        def wait_for(event):
            try:
                observed = events.get(timeout=timeout)
            except Empty:
                raise Failure(f"realtime subscriber timed out waiting for {event}") from None
            require(observed == event, f"realtime subscriber exited before {event}")

        try:
            with process.stdin:
                json.dump(config, process.stdin)
            wait_for("joined")
            yield lambda: wait_for("changed")
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            reader.join(timeout=1)
