"""Local experience service: HTTP endpoints, request queue, lifecycle helpers.

The service is a single local process. It owns one SQLite database (WAL), a
fixed pool of request workers, and a singleton lock so a second start on the
same DB/lock is refused instead of silently competing for the file.

Entry points:

* :class:`exp_agent.service.server.ExperienceService` -- start / stop / health
* :class:`exp_agent.service.queue.RequestQueue` -- 4-worker request pool
* :func:`exp_agent.service.server.main` -- ``python -m exp_agent.service``
"""

from .queue import (
    Metrics,
    QueueClosed,
    QueueError,
    RequestQueue,
)
from .server import (
    DEFAULT_BOOT_TIMEOUT_S,
    DEFAULT_WORKERS,
    ExperienceService,
    PortInUse,
    ServiceAlreadyRunning,
    ServiceError,
    acquire_singleton_lock,
    main,
    port_in_use,
    release_singleton_lock,
    wait_for_health,
)

__all__ = [
    "DEFAULT_BOOT_TIMEOUT_S",
    "DEFAULT_WORKERS",
    "ExperienceService",
    "Metrics",
    "PortInUse",
    "QueueClosed",
    "QueueError",
    "RequestQueue",
    "ServiceAlreadyRunning",
    "ServiceError",
    "acquire_singleton_lock",
    "main",
    "port_in_use",
    "release_singleton_lock",
    "wait_for_health",
]
