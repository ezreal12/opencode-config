"""Fixed-size request queue and latency metrics for the experience service.

Design: one process, one SQLite database in WAL mode, four request workers.
Reads share the queue; writes are serialised by the handler's database lock.
The queue reports how many requests were submitted, completed, failed, and how
many waited at once, so ``GET /metrics`` can expose real numbers instead of a
constant.

``RequestQueue`` is deliberately dependency-free. ``Metrics`` stores a bounded
window of latency samples and reports nearest-rank percentiles.
"""

from __future__ import annotations

import math
import queue
import threading
import time
from collections import deque
from concurrent.futures import Future
from typing import Any, Callable

DEFAULT_WORKERS = 4


class QueueError(RuntimeError):
    """Base error for queue operations."""


class QueueClosed(QueueError):
    """Raised when a task is submitted after the queue was closed."""


class RequestQueue:
    """A bounded worker pool that runs submitted callables in fixed workers.

    Each submission returns a :class:`concurrent.futures.Future`. The HTTP
    handler waits on that future, with a timeout, so a slow request cannot
    block the accept loop forever.
    """

    def __init__(self, workers: int = DEFAULT_WORKERS) -> None:
        if workers < 1:
            raise ValueError("workers must be >= 1")
        self.workers = int(workers)
        self._queue: "queue.Queue[Any]" = queue.Queue()
        self._lock = threading.Lock()
        self._closed = False
        self._threads: list[threading.Thread] = []

        self.submitted = 0
        self.completed = 0
        self.failed = 0
        self.waiting = 0
        self.max_waiting = 0

        for index in range(self.workers):
            thread = threading.Thread(
                target=self._loop,
                name=f"exp-agent-worker-{index}",
                daemon=True,
            )
            thread.start()
            self._threads.append(thread)

    # -- submission -----------------------------------------------------
    def submit(
        self,
        fn: Callable[..., Any],
        *args: Any,
        **kwargs: Any,
    ) -> Future:
        """Queue ``fn(*args, **kwargs)`` and return its future."""
        future: Future = Future()
        with self._lock:
            if self._closed:
                raise QueueClosed("request queue is closed")
            self.submitted += 1
            self.waiting += 1
            self.max_waiting = max(self.max_waiting, self.waiting)
        self._queue.put((future, fn, args, kwargs))
        return future

    # -- worker ---------------------------------------------------------
    def _loop(self) -> None:
        while True:
            item = self._queue.get()
            try:
                if item is None:
                    return
                future, fn, args, kwargs = item
                with self._lock:
                    self.waiting -= 1
                try:
                    result = fn(*args, **kwargs)
                except Exception as exc:  # noqa: BLE001 - report to the caller
                    with self._lock:
                        self.failed += 1
                    if not future.cancelled():
                        future.set_exception(exc)
                else:
                    if not future.cancelled():
                        future.set_result(result)
                finally:
                    with self._lock:
                        self.completed += 1
            finally:
                self._queue.task_done()

    # -- lifecycle ------------------------------------------------------
    def close(self, timeout: float = 30.0) -> None:
        """Stop accepting work, drain submitted tasks, and join workers."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
        for _ in range(self.workers):
            self._queue.put(None)
        deadline = time.monotonic() + max(0.0, float(timeout))
        for thread in self._threads:
            thread.join(max(0.0, deadline - time.monotonic()))

    @property
    def closed(self) -> bool:
        return self._closed

    def snapshot(self) -> dict[str, int]:
        """Return the queue counters without exposing internals."""
        with self._lock:
            return {
                "workers": self.workers,
                "submitted": self.submitted,
                "completed": self.completed,
                "failed": self.failed,
                "waiting": self.waiting,
                "max_waiting": self.max_waiting,
            }


def _percentile(values: list[float], fraction: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    rank = max(1, math.ceil(fraction * len(ordered)))
    return ordered[min(len(ordered) - 1, rank - 1)]


class Metrics:
    """Bounded request-latency counters shared by all handlers."""

    def __init__(self, window: int = 10_000) -> None:
        if window < 1:
            raise ValueError("window must be >= 1")
        self._lock = threading.Lock()
        self._latencies: deque[float] = deque(maxlen=window)
        self._health: deque[float] = deque(maxlen=window)
        self.requests = 0
        self.errors = 0

    def record(self, latency_ms: float, *, ok: bool = True, health: bool = False) -> None:
        value = float(latency_ms)
        with self._lock:
            self.requests += 1
            if not ok:
                self.errors += 1
            self._latencies.append(value)
            if health:
                self._health.append(value)

    def snapshot(self) -> dict[str, float | int]:
        with self._lock:
            samples = list(self._latencies)
            health = list(self._health)
            requests = self.requests
            errors = self.errors
        return {
            "requests": requests,
            "errors": errors,
            "p50_ms": round(_percentile(samples, 0.50), 3),
            "p95_ms": round(_percentile(samples, 0.95), 3),
            "health_ms": round(_percentile(health, 0.50), 3),
        }
