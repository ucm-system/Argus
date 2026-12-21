"""Incremental Server-Sent Events parser.

The proxy forwards upstream bytes unchanged; this parser receives a copy of
each chunk and emits completed SSE events with the monotonic arrival time.
"""
from __future__ import annotations

import codecs
from dataclasses import dataclass


@dataclass
class SSEEvent:
    event: str
    data: str
    timestamp: float


class SSEParser:
    def __init__(self) -> None:
        self._decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self._buffer = ""
        self._event = ""
        self._data: list[str] = []

    def _line(self, line: str, timestamp: float, events: list[SSEEvent]) -> None:
        if line == "":
            if self._data:
                events.append(SSEEvent(self._event or "message", "\n".join(self._data), timestamp))
            self._event = ""
            self._data = []
            return
        if line.startswith(":"):
            return
        field, sep, value = line.partition(":")
        if sep and value.startswith(" "):
            value = value[1:]
        if field == "event":
            self._event = value
        elif field == "data":
            self._data.append(value)
        # id / retry are not needed for timing/usage observation.

    def feed(self, chunk: bytes, timestamp: float) -> list[SSEEvent]:
        events: list[SSEEvent] = []
        if not chunk:
            return events
        self._buffer += self._decoder.decode(chunk, final=False)
        while True:
            s = self._buffer
            i_n = s.find("\n")
            i_r = s.find("\r")
            if i_n < 0 and i_r < 0:
                break
            if i_r >= 0 and (i_n < 0 or i_r < i_n):
                if i_r == len(s) - 1:
                    # Could be a CRLF split across two byte chunks.
                    break
                end = i_r
                sep_len = 2 if s[i_r + 1] == "\n" else 1
            else:
                end = i_n
                sep_len = 1
            line = s[:end]
            self._buffer = s[end + sep_len :]
            self._line(line, timestamp, events)
        return events

    def finish(self, timestamp: float) -> list[SSEEvent]:
        events: list[SSEEvent] = []
        self._buffer += self._decoder.decode(b"", final=True)
        if self._buffer:
            # A final line without trailing newline is still a line; a final
            # event without a blank separator is dispatched if it had data.
            self._line(self._buffer.rstrip("\r\n"), timestamp, events)
            self._buffer = ""
        self._line("", timestamp, events)
        return events

