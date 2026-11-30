"""Companion to the Windows CI test: read exactly what WSL receives in raw mode."""
import base64
import os
import pathlib
import select
import sys
import termios
import time
import tty

folder = pathlib.Path(sys.argv[1])
fd = sys.stdin.fileno()
original = termios.tcgetattr(fd)
try:
    tty.setraw(fd)
    clipboard = base64.b64encode("WSL 复制 🌙".encode())
    sys.stdout.buffer.write(b"\x1b[?2004h\x1b]52;c;" + clipboard + b"\x07")
    sys.stdout.buffer.flush()
    (folder / "raw-ready").touch()
    data = bytearray()
    deadline = time.monotonic() + 45
    # The driver sends four pasted frames, then Enter. Keep any extra bytes for comparison.
    while not data.endswith(b"\x1b[201~\r") and time.monotonic() < deadline:
        if select.select([fd], [], [], 1)[0]:
            data.extend(os.read(fd, 65536))
    (folder / "raw-result").write_bytes(data)
finally:
    sys.stdout.buffer.write(b"\x1b[?2004l")
    sys.stdout.buffer.flush()
    termios.tcsetattr(fd, termios.TCSADRAIN, original)
