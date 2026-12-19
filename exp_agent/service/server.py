"""HTTP experience service with a singleton lock and a four-worker queue.

Endpoints (all JSON):

* ``GET  /health``   -- liveness plus DB check
* ``GET  /retrieve`` -- hybrid retrieval (active rows only)
* ``POST /learn``    -- validate + store an experience
* ``GET  /learned``  -- list learned rows (optionally by status)
* ``POST /review``   -- approve / reject / retire one row
* ``GET  /metrics``  -- request, latency, queue, and DB counters

Lifecycle contract from the ops document:

* one process per database (``acquire_singleton_lock``)
* SQLite ``journal_mode=WAL``
* four request workers
* a port check before binding, and a bind error if the port is taken
* a first-boot wait of up to 60 s for ``/health``
* graceful shutdown (stop accepting, drain, WAL checkpoint, remove lock)
* restart after a crash: a dead-pid lock is reclaimed; a live fresh lock blocks

The service resolves a real embedding model by default (``allow_models=True``).
Wave-2 serves with ``intfloat/multilingual-e5-small`` (384 dims) to hold the
300 ms end-to-end budget, while ``BAAI/bge-m3`` (1024 dims) stays loaded and
recorded as the secondary model. ``/health`` reports the service model, its
dimension, and every loaded model. Callers that must stay offline pass
``allow_models=False``.
"""

from __future__ import annotations

import argparse
import json
import os
import socket
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Sequence
from urllib.parse import parse_qs, urlparse

from exp_agent.db import schema
from exp_agent.decision import adapter as decision_adapter
from exp_agent.learn.validate import handle_learn_post
from exp_agent.repo import store as repo
from exp_agent.retrieval import embedding, search
from exp_agent.review.queue import (
    InvalidTransition,
    ReviewQueue,
    ReviewError,
    UnknownExperience,
)
from exp_agent.service.queue import Metrics, QueueClosed, RequestQueue

DEFAULT_WORKERS = 4
DEFAULT_BOOT_TIMEOUT_S = 60.0
STALE_LOCK_AFTER_S = 3600.0
DEFAULT_REQUEST_TIMEOUT_S = 30.0
DEFAULT_DECISION_CONTEXT_CHARS = 1_000_000
DEFAULT_DECISION_THRESHOLD = 0.5

_INVALID_JSON = object()


class ServiceError(RuntimeError):
    """Base error for service lifecycle operations."""


class ServiceAlreadyRunning(ServiceError):
    """A live process already holds the singleton lock."""


class PortInUse(ServiceError):
    """The requested port already accepts connections."""


# --------------------------------------------------------------------------- #
# Lock / port / health helpers
# --------------------------------------------------------------------------- #
def _pid_alive(pid: int) -> bool:
    """Cross-platform liveness probe that never signals the target process."""
    if pid <= 0:
        return False
    if os.name == "nt":
        import ctypes

        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            ok = kernel32.GetExitCodeProcess(handle, ctypes.byref(code))
            return bool(ok) and code.value == STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def acquire_singleton_lock(
    path: str | Path,
    *,
    stale_after_s: float = STALE_LOCK_AFTER_S,
    pid: int | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Acquire one lock file or raise ``ServiceAlreadyRunning``.

    A lock is reclaimed when its pid is dead or its timestamp is older than
    ``stale_after_s`` (one hour by default, per the ops rollback rules). The
    caller owns the returned ``path`` and should call
    :func:`release_singleton_lock`.
    """
    lock_path = Path(path)
    current_pid = int(pid if pid is not None else os.getpid())
    stamp = float(time.time() if now is None else now)
    reclaimed = False

    if lock_path.exists():
        try:
            data = json.loads(lock_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            data = {}
        old_pid = int(data.get("pid", 0) or 0)
        old_ts = float(data.get("ts", 0.0) or 0.0)
        fresh = (stamp - old_ts) <= stale_after_s
        if old_pid and _pid_alive(old_pid) and fresh:
            raise ServiceAlreadyRunning(
                f"service lock {lock_path} held by live pid {old_pid}"
            )
        lock_path.unlink(missing_ok=True)
        reclaimed = True

    lock_path.write_text(
        json.dumps({"pid": current_pid, "ts": stamp}), encoding="utf-8"
    )
    return {
        "path": str(lock_path),
        "pid": current_pid,
        "reclaimed": reclaimed,
    }


def release_singleton_lock(path: str | Path, *, pid: int | None = None) -> bool:
    """Remove ``path`` when it is ours (or when ``pid`` is omitted)."""
    lock_path = Path(path)
    if not lock_path.exists():
        return False
    if pid is not None:
        try:
            data = json.loads(lock_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            data = {}
        if int(data.get("pid", 0) or 0) != int(pid):
            return False
    lock_path.unlink(missing_ok=True)
    return True


def port_in_use(host: str, port: int, *, timeout: float = 0.2) -> bool:
    """Return True when a TCP connect to ``host:port`` succeeds."""
    if port in (0, None):
        return False
    try:
        with socket.create_connection((host, int(port)), timeout=timeout):
            return True
    except OSError:
        return False


def wait_for_health(
    host: str,
    port: int,
    *,
    timeout_s: float = DEFAULT_BOOT_TIMEOUT_S,
    interval_s: float = 0.02,
) -> bool:
    """Poll ``GET /health`` until it reports ok or ``timeout_s`` elapses."""
    deadline = time.perf_counter() + max(0.0, float(timeout_s))
    while time.perf_counter() < deadline:
        try:
            url = f"http://{host}:{int(port)}/health"
            with urllib.request.urlopen(url, timeout=1.0) as response:
                payload = json.loads(response.read().decode("utf-8"))
            if payload.get("ok"):
                return True
        except (urllib.error.URLError, OSError, ValueError, TimeoutError):
            pass
        time.sleep(interval_s)
    return False


# --------------------------------------------------------------------------- #
# HTTP handler
# --------------------------------------------------------------------------- #
class _QuietServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address, handler_cls, *, service: "ExperienceService"):
        self.service = service
        super().__init__(server_address, handler_cls)

    def handle_error(self, request, client_address):  # noqa: D401 - silence tracebacks
        # A client that timed out mid-response is expected during load tests.
        pass


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, *args):  # keep stdout quiet
        pass

    def _send(self, code: int, payload: dict[str, Any]) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(int(code))
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        self._handle("GET", parsed.path, parse_qs(parsed.query), None)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        length = int(self.headers.get("Content-Length", "0") or 0)
        raw = self.rfile.read(length) if length else b""
        if not raw:
            body: Any = {}
        else:
            try:
                body = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                body = _INVALID_JSON
        self._handle("POST", parsed.path, parse_qs(parsed.query), body)

    def _handle(
        self,
        method: str,
        path: str,
        query: dict[str, list[str]],
        body: Any,
    ) -> None:
        service: ExperienceService = self.server.service  # type: ignore[attr-defined]
        started = time.perf_counter()
        health_request = method == "GET" and path == "/health"
        metrics_request = method == "GET" and path == "/metrics"

        if health_request:
            code, payload = service.health()
        elif metrics_request:
            code, payload = service.metrics_endpoint()
        elif service.queue is None:
            code, payload = 503, {"ok": False, "error": "service_not_running"}
        else:
            try:
                future = service.queue.submit(service.dispatch, method, path, query, body)
                code, payload = future.result(timeout=service.request_timeout_s)
            except QueueClosed:
                code, payload = 503, {"ok": False, "error": "service_stopping"}
            except TimeoutError:
                code, payload = 504, {"ok": False, "error": "request_timeout"}
            except Exception as exc:  # noqa: BLE001 - never kill the request thread
                code, payload = 500, {
                    "ok": False,
                    "error": type(exc).__name__,
                    "detail": str(exc)[:400],
                }

        latency_ms = (time.perf_counter() - started) * 1000.0
        service.metrics.record(latency_ms, ok=int(code) < 500, health=health_request)
        self._send(code, payload)



# --------------------------------------------------------------------------- #
# Service
# --------------------------------------------------------------------------- #
class ExperienceService:
    """One local HTTP service over one SQLite database."""

    def __init__(
        self,
        db_path: str | Path,
        *,
        host: str = "127.0.0.1",
        port: int = 0,
        workers: int = DEFAULT_WORKERS,
        lock_path: str | Path | None = None,
        stale_after_s: float = STALE_LOCK_AFTER_S,
        allow_models: bool = True,
        allow_decision_model: bool = True,
        decision_context_chars: int = DEFAULT_DECISION_CONTEXT_CHARS,
        decision_threshold: float = DEFAULT_DECISION_THRESHOLD,
        boot_timeout_s: float = DEFAULT_BOOT_TIMEOUT_S,
        request_timeout_s: float = DEFAULT_REQUEST_TIMEOUT_S,
        remove_lock_on_stop: bool = True,
    ) -> None:
        if workers < 1:
            raise ValueError("workers must be >= 1")
        self.db_path = str(db_path)
        self.host = host
        self.port = int(port)
        self.workers = int(workers)
        if lock_path is not None:
            self.lock_path = Path(lock_path)
        elif self.db_path == ":memory:":
            # An in-memory DB is process-local: no cross-process lock file.
            self.lock_path = None
        else:
            self.lock_path = Path(self.db_path + ".lock")
        self.stale_after_s = float(stale_after_s)
        self.allow_models = bool(allow_models)
        self.allow_decision_model = bool(allow_decision_model)
        self.decision_context_chars = int(decision_context_chars)
        self.decision_threshold = float(decision_threshold)
        self.decision = (
            decision_adapter.SemanticRouterDecisionAdapter(
                threshold=self.decision_threshold,
                max_context_chars=self.decision_context_chars,
            )
            if self.allow_decision_model
            else None
        )
        self.boot_timeout_s = float(boot_timeout_s)
        self.request_timeout_s = float(request_timeout_s)
        self.remove_lock_on_stop = bool(remove_lock_on_stop)

        self.conn: sqlite3.Connection | None = None
        self.store: repo.ExperienceStore | None = None
        self.review: ReviewQueue | None = None
        self.embedder: embedding.Embedder | None = None
        self.embedder_selection: embedding.EmbedderSelection | None = None
        self.embedder_name: str | None = None
        self.embedder_dim: int | None = None
        self.secondary_embedder: embedding.Embedder | None = None
        self.secondary_selection: embedding.EmbedderSelection | None = None
        self.embedder_models: list[dict[str, Any]] = []
        self.queue: RequestQueue | None = None
        self.server: _QuietServer | None = None
        self.thread: threading.Thread | None = None
        self.metrics = Metrics()
        self.vector_enabled = False
        self._db_lock = threading.RLock()
        self._state = "init"
        self._lock_info: dict[str, Any] | None = None
        self._started_at: float | None = None
        self.boot_ms: float | None = None

    # -- lifecycle ------------------------------------------------------
    @property
    def state(self) -> str:
        return self._state

    @property
    def url(self) -> str:
        return f"http://{self.host}:{self.port}"

    def start(self, *, wait: bool = True, timeout_s: float | None = None) -> "ExperienceService":
        """Acquire the lock, open the DB, bind the port, and start workers."""
        if self._state == "running":
            raise ServiceError("service is already running")

        self._started_at = time.perf_counter()
        if self.lock_path is not None:
            self._lock_info = acquire_singleton_lock(
                self.lock_path, stale_after_s=self.stale_after_s
            )
        else:
            self._lock_info = None

        try:
            if self.port and port_in_use(self.host, self.port):
                raise PortInUse(f"port {self.port} on {self.host} is already in use")

            self._open_db()
            self.queue = RequestQueue(self.workers)
            self.server = _QuietServer(
                (self.host, self.port), _Handler, service=self
            )
            self.port = int(self.server.server_address[1])
            self.thread = threading.Thread(
                target=self.server.serve_forever,
                name="exp-agent-http",
                daemon=True,
            )
            self.thread.start()
            self._state = "running"

            if wait:
                effective = self.boot_timeout_s if timeout_s is None else float(timeout_s)
                if not wait_for_health(self.host, self.port, timeout_s=effective):
                    raise ServiceError(
                        f"service did not become healthy within {effective:.1f}s"
                    )
            self.boot_ms = round(
                (time.perf_counter() - self._started_at) * 1000.0, 3
            )
            return self
        except BaseException:
            self._state = "failed"
            self._teardown()
            raise

    def _open_db(self) -> None:
        # Wave-2: e5-small (384) serves; bge-m3 stays loaded and recorded.
        selection = embedding.resolve_service_embedder(
            allow_models=self.allow_models
        )
        self.embedder = selection.embedder
        self.embedder_selection = selection
        self.secondary_selection = selection.secondary
        self.secondary_embedder = (
            selection.secondary.embedder
            if selection.secondary is not None
            else None
        )
        self.embedder_models = list(selection.models)
        self.embedder_name = selection.model_id or getattr(
            selection.embedder, "name", "unknown"
        )
        dim = selection.dim or schema.embedding_dim_for(selection.model_id)
        self.embedder_dim = int(dim)
        schema.set_embedding_dim(self.embedder_dim)

        db_conn = sqlite3.connect(self.db_path, check_same_thread=False)
        db_conn.row_factory = sqlite3.Row
        if self.db_path != ":memory:":
            db_conn.execute("PRAGMA journal_mode=WAL")
        db_conn.execute("PRAGMA foreign_keys=ON")
        db_conn.execute("PRAGMA busy_timeout=5000")
        db_conn.execute("PRAGMA synchronous=NORMAL")
        try:
            schema.create_schema(db_conn, with_vec=True, dim=self.embedder_dim)
            self.vector_enabled = True
        except schema.MissingDependency:
            schema.create_schema(db_conn, with_vec=False)
            self.vector_enabled = False

        self.conn = db_conn
        self.store = repo.ExperienceStore(db_conn)
        self.review = ReviewQueue(db_conn)
        search.ensure_indexes(db_conn, rebuild=True)

    def _teardown(self) -> None:
        server = self.server
        thread = self.thread
        if server is not None:
            if thread is not None and thread.is_alive():
                try:
                    server.shutdown()
                except Exception:  # noqa: BLE001 - best effort teardown
                    pass
            try:
                server.server_close()
            except Exception:  # noqa: BLE001
                pass
        if thread is not None and thread.is_alive():
            thread.join(timeout=5.0)
        self.server = None
        self.thread = None

        pending_queue = self.queue
        if pending_queue is not None:
            try:
                pending_queue.close(timeout=30.0)
            except Exception:  # noqa: BLE001
                pass
        self.queue = None

        conn = self.conn
        if conn is not None:
            try:
                conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                conn.commit()
            except Exception:  # noqa: BLE001
                pass
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass
        self.conn = None

        if self._lock_info is not None and self.remove_lock_on_stop:
            try:
                release_singleton_lock(
                    self._lock_info["path"], pid=self._lock_info["pid"]
                )
            except Exception:  # noqa: BLE001
                pass
        self._lock_info = None

    def stop(self) -> None:
        """Drain work, checkpoint WAL, close the DB, and release the lock."""
        if self._state == "stopped":
            return
        self._state = "stopping"
        self._teardown()
        self._state = "stopped"

    def __enter__(self) -> "ExperienceService":
        return self.start()

    def __exit__(self, exc_type, exc, tb) -> None:
        self.stop()

    # -- handlers -------------------------------------------------------
    def health(self) -> tuple[int, dict[str, Any]]:
        db_state = "ok"
        detail = ""
        try:
            conn = self.conn
            if conn is None:
                raise ServiceError("database is not open")
            with self._db_lock:
                conn.execute("SELECT 1").fetchone()
        except Exception as exc:  # noqa: BLE001 - health must answer
            db_state = "error"
            detail = f"{type(exc).__name__}: {str(exc)[:200]}"

        uptime_ms = None
        if self._started_at is not None:
            uptime_ms = round((time.perf_counter() - self._started_at) * 1000.0, 3)
        payload = {
            "ok": db_state == "ok",
            "status": "ok" if db_state == "ok" else "degraded",
            "service": "experience-agent",
            "db": db_state,
            "vector": self.vector_enabled,
            "model": self.embedder_name,
            "dim": self.embedder_dim,
            "allow_models": self.allow_models,
            "bge_m3_loaded": (
                self.embedder_selection.bge_m3_loaded
                if self.embedder_selection is not None
                else False
            ),
            "models": self.embedder_models,
            "embedder": {
                "model": self.embedder_name,
                "dim": self.embedder_dim,
                "source": (
                    self.embedder_selection.source
                    if self.embedder_selection is not None
                    else None
                ),
                "real_model": bool(
                    self.embedder_selection is not None
                    and not self.embedder_selection.used_hash
                ),
                "service_model": self.embedder_name,
                "bge_m3_loaded": (
                    self.embedder_selection.bge_m3_loaded
                    if self.embedder_selection is not None
                    else False
                ),
                "secondary": (
                    {
                        "model": self.secondary_selection.model_id,
                        "dim": self.secondary_selection.dim,
                        "loaded": not self.secondary_selection.used_hash,
                    }
                    if self.secondary_selection is not None
                    else None
                ),
                "models": self.embedder_models,
            },
            "workers": self.workers,
            "decision": {
                "adapter": self.decision.name if self.decision is not None else None,
                "model": self.decision.model_id if self.decision is not None else None,
                "loaded": bool(self.decision is not None and self.decision.is_loaded),
                "ready": bool(self.decision is not None and self.decision.is_loaded),
                "calibrated": bool(self.decision is not None and self.decision.calibrated),
                "scoring_max_tokens": (
                    self.decision.max_tokens if self.decision is not None else None
                ),
                "selection_cap": None,
            },
            "boot_ms": self.boot_ms,
            "uptime_ms": uptime_ms,
        }
        if detail:
            payload["detail"] = detail
        return (200 if db_state == "ok" else 503), payload

    def metrics_endpoint(self) -> tuple[int, dict[str, Any]]:
        snapshot = self.metrics.snapshot()
        queue_snapshot = (
            self.queue.snapshot()
            if self.queue is not None
            else {
                "workers": self.workers,
                "submitted": 0,
                "completed": 0,
                "failed": 0,
                "waiting": 0,
                "max_waiting": 0,
            }
        )
        rows = 0
        try:
            if self.store is not None:
                with self._db_lock:
                    rows = self.store.count()
        except Exception:  # noqa: BLE001
            rows = 0

        payload = {
            "ok": True,
            "service": "experience-agent",
            "workers": self.workers,
            "vector": self.vector_enabled,
            "boot_ms": self.boot_ms,
            "rows": rows,
            "queue": queue_snapshot,
        }
        payload.update(snapshot)
        return 200, payload

    def dispatch(
        self,
        method: str,
        path: str,
        query: dict[str, list[str]],
        body: Any,
    ) -> tuple[int, dict[str, Any]]:
        if path == "/learn" and method == "POST":
            return self.learn(body)
        if path == "/learned" and method == "GET":
            return self.learned(query)
        if path == "/retrieve" and method == "GET":
            return self.retrieve(query)
        if path == "/select" and method in ("GET", "POST"):
            return self.select(query, body)
        if path == "/review" and method == "POST":
            return self.review_row(body)
        if path == "/health" and method == "GET":
            return self.health()
        if path == "/metrics" and method == "GET":
            return self.metrics_endpoint()
        return 404, {"ok": False, "error": "not_found", "path": path}

    def learn(self, body: Any) -> tuple[int, dict[str, Any]]:
        if body is _INVALID_JSON:
            return 400, {"ok": False, "error": "invalid_json"}
        if not isinstance(body, dict):
            return 400, {"ok": False, "error": "body_must_be_object"}
        payload = body.get("payload") if isinstance(body.get("payload"), dict) else body
        project_key = body.get("project_key")
        store = self.store
        if store is None:
            return 503, {"ok": False, "error": "database_not_open"}

        with self._db_lock:
            result = handle_learn_post(store, payload, project_key=project_key)
            status = int(result["status"])
            out = dict(result["body"])
            exp_id = out.get("id")
            if status in (201, 202) and isinstance(exp_id, int):
                self._embed_row(exp_id)
        return status, out

    def learned(self, query: dict[str, list[str]]) -> tuple[int, dict[str, Any]]:
        review = self.review
        if review is None:
            return 503, {"ok": False, "error": "database_not_open"}
        status = first(query, "status")
        try:
            limit = int(first(query, "limit", "100"))
        except ValueError:
            return 400, {"ok": False, "error": "invalid_limit"}
        limit = max(1, min(limit, 1000))
        with self._db_lock:
            rows = review.list(status=status) if status else review.list()
        items = [self._serialize(row) for row in rows[:limit]]
        return 200, {"ok": True, "count": len(items), "items": items}

    def select(self, query: dict[str, list[str]], body: Any = None) -> tuple[int, dict[str, Any]]:
        text = first(query, "query") or first(query, "q")
        if not text and isinstance(body, dict):
            raw = body.get("query") or body.get("q")
            text = str(raw) if raw is not None else ""
        if not text:
            return 400, {"ok": False, "error": "missing_query"}
        project_key = first(query, "project_key") or None
        domain = first(query, "domain") or None
        raw_threshold = first(query, "threshold", "")
        threshold: float | None = None
        if raw_threshold:
            try:
                threshold = float(raw_threshold)
            except ValueError:
                return 400, {"ok": False, "error": "invalid_threshold"}
        decision = self.decision
        if decision is None:
            return 503, {"ok": False, "error": "decision_model_disabled"}
        try:
            decision.ensure_loaded()
        except decision_adapter.DecisionModelUnavailable as exc:
            return 503, {
                "ok": False,
                "error": "decision_model_unavailable",
                "detail": str(exc)[:400],
            }
        conn = self.conn
        if conn is None:
            return 503, {"ok": False, "error": "database_not_open"}
        with self._db_lock:
            rows = self._active_rows(project_key=project_key, domain=domain)
        candidates = [
            {
                "id": str(row.get("id")),
                "text": " ".join(
                    str(row.get(key) or "")
                    for key in ("trigger", "mistake", "action_text", "tags", "domain")
                ),
            }
            for row in rows
        ]
        try:
            result = decision.decide(text, candidates, threshold=threshold)
            rendered = decision.render_context(text, candidates, result)
        except decision_adapter.DecisionInputTooLarge as exc:
            return 413, {"ok": False, "error": "input_too_large", "detail": str(exc)[:400]}
        except decision_adapter.DecisionContextExceeded as exc:
            return 507, {
                "ok": False,
                "error": "context_limit_exceeded",
                "detail": str(exc)[:400],
                "selected_count": len(result.selected_indices),
                "eligible": len(rows),
                "truncated": False,
            }
        except decision_adapter.DecisionModelUnavailable as exc:
            return 503, {
                "ok": False,
                "error": "decision_model_unavailable",
                "detail": str(exc)[:400],
            }
        items = [self._serialize(rows[index]) for index in result.selected_indices]
        return 200, {
            "ok": True,
            "query": text,
            "model": decision.model_id,
            "adapter": decision.name,
            "threshold": result.threshold,
            "eligible": len(rows),
            "selected_count": len(items),
            "selected_ids": result.selected_ids,
            "items": items,
            "context_chars": rendered["context_chars"],
            "prompt_tokens_est": rendered["prompt_tokens_est"],
            "selection_cap": None,
            "truncated": False,
            "llm_calls": decision_adapter.llm_calls(),
        }

    def _active_rows(
        self, *, project_key: str | None = None, domain: str | None = None
    ) -> list[dict[str, Any]]:
        conn = self.conn
        if conn is None:
            return []
        rows = conn.execute(
            f'SELECT * FROM {schema.EXPERIENCE_TABLE} WHERE status = ? ORDER BY id ASC',
            ("active",),
        ).fetchall()
        out: list[dict[str, Any]] = []
        for row in rows:
            data = dict(row)
            row_project = data.get("project_key")
            if (
                project_key is not None
                and row_project is not None
                and str(row_project) != project_key
            ):
                continue
            if domain is not None:
                if domain not in _json_list(data.get("domain")):
                    continue
            out.append(data)
        return out
    def retrieve(self, query: dict[str, list[str]]) -> tuple[int, dict[str, Any]]:
        text = first(query, "query") or first(query, "q")
        if not text:
            return 400, {"ok": False, "error": "missing_query"}
        project_key = first(query, "project_key") or None
        domain = first(query, "domain") or None
        raw_top_k = str(first(query, "top_k", "")).strip().lower()
        try:
            top_k = 0 if raw_top_k in ("", "0", "all") else int(raw_top_k)
        except ValueError:
            return 400, {"ok": False, "error": "invalid_top_k"}
        if top_k < 0:
            return 400, {"ok": False, "error": "invalid_top_k"}
        # 0 = every eligible row (no artificial top-8 cap, supervisor #195).

        conn = self.conn
        store = self.store
        if conn is None or store is None:
            return 503, {"ok": False, "error": "database_not_open"}

        with self._db_lock:
            eligible = len(
                search.eligible_ids(conn, project_key=project_key, domain=domain)
            )
            effective_k = top_k if top_k > 0 else max(1, eligible)
            pool = max(search.DEFAULT_POOL, effective_k)
            if self.vector_enabled and self.embedder is not None:
                result = search.search(
                    conn,
                    text,
                    embedder=self.embedder,
                    project_key=project_key,
                    domain=domain,
                    top_k=effective_k,
                    pool=pool,
                )
            else:
                result = search.search(
                    conn,
                    text,
                    project_key=project_key,
                    domain=domain,
                    top_k=effective_k,
                    pool=pool,
                )
            items = []
            for hit in result.hits:
                row = store.get(hit.id)
                if row is None:
                    continue
                items.append(
                    {
                        "id": hit.id,
                        "score": round(hit.score, 6),
                        "ranks": hit.ranks,
                        "item": self._serialize(row),
                    }
                )
        return 200, {
            "ok": True,
            "query": text,
            "count": len(items),
            "eligible": result.eligible,
            "k": result.k,
            "top_k": effective_k,
            "selection_cap": None if top_k == 0 else top_k,
            "truncated": False,
            "items": items,
        }

    def review_row(self, body: Any) -> tuple[int, dict[str, Any]]:
        if body is _INVALID_JSON:
            return 400, {"ok": False, "error": "invalid_json"}
        if not isinstance(body, dict):
            return 400, {"ok": False, "error": "body_must_be_object"}
        raw_id = body.get("id")
        try:
            exp_id = int(raw_id)
        except (TypeError, ValueError):
            return 400, {"ok": False, "error": "invalid_id"}
        action = str(body.get("action", "")).strip().lower()
        actor = str(body.get("actor", "human"))

        review = self.review
        if review is None:
            return 503, {"ok": False, "error": "database_not_open"}

        try:
            with self._db_lock:
                if action == "approve":
                    row = review.approve(exp_id, actor=actor)
                    self._embed_row(exp_id)
                elif action == "reject":
                    row = review.reject(exp_id, actor=actor)
                    self._remove_vector(exp_id)
                elif action == "retire":
                    row = review.retire(exp_id, actor=actor)
                    self._remove_vector(exp_id)
                else:
                    return 400, {"ok": False, "error": "invalid_action"}
        except UnknownExperience:
            return 404, {"ok": False, "error": "not_found", "id": exp_id}
        except InvalidTransition as exc:
            return 409, {"ok": False, "error": "invalid_transition", "detail": str(exc)}
        except ReviewError as exc:
            return 400, {"ok": False, "error": "review_error", "detail": str(exc)}

        return 200, {"ok": True, "item": self._serialize(row)}

    # -- helpers --------------------------------------------------------
    def _embed_row(self, exp_id: int) -> None:
        if not self.vector_enabled or self.embedder is None or self.conn is None:
            return
        store = self.store
        if store is None:
            return
        row = store.get(exp_id)
        if row is None:
            return
        text = " ".join(
            str(row.get(key) or "")
            for key in ("trigger", "mistake", "action_text", "tags", "domain")
        )
        vector = self.embedder.embed([text])[0]
        search.store_embedding(self.conn, exp_id, vector)

    def _remove_vector(self, exp_id: int) -> None:
        if not self.vector_enabled or self.conn is None:
            return
        try:
            self.conn.execute(
                f"DELETE FROM {schema.VEC_TABLE} WHERE experience_id = ?",
                (int(exp_id),),
            )
            self.conn.commit()
        except sqlite3.Error:
            pass

    @staticmethod
    def _serialize(row: Any) -> dict[str, Any]:
        data = dict(row)
        for key in ("domain", "tags"):
            value = data.get(key)
            if isinstance(value, str):
                try:
                    data[key] = json.loads(value)
                except (TypeError, ValueError):
                    data[key] = []
        return data

    def info(self) -> dict[str, Any]:
        return {
            "ok": self._state == "running",
            "state": self._state,
            "pid": os.getpid(),
            "host": self.host,
            "port": self.port,
            "db": self.db_path,
            "lock": str(self.lock_path) if self.lock_path is not None else None,
            "workers": self.workers,
            "vector": self.vector_enabled,
            "model": self.embedder_name,
            "dim": self.embedder_dim,
            "allow_models": self.allow_models,
            "bge_m3_loaded": (
                self.embedder_selection.bge_m3_loaded
                if self.embedder_selection is not None
                else False
            ),
            "models": self.embedder_models,
            "decision_model": self.decision.model_id if self.decision is not None else None,
            "decision_loaded": bool(self.decision is not None and self.decision.is_loaded),
            "decision_selection_cap": None,
            "boot_ms": self.boot_ms,
        }


def _json_list(value: Any) -> list[str]:
    if value is None:
        return []
    if isinstance(value, (list, tuple, set)):
        return [str(item) for item in value]
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except (TypeError, ValueError):
            return [value]
        if isinstance(parsed, list):
            return [str(item) for item in parsed]
        return [str(parsed)]
    return [str(value)]


def first(query: dict[str, Sequence[str]], key: str, default: str = "") -> str:
    values = query.get(key)
    if not values:
        return default
    return str(values[0])


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Experience agent HTTP service")
    parser.add_argument("--db", default=os.environ.get("EXP_AGENT_DB", "exp_agent.db"))
    parser.add_argument("--host", default=os.environ.get("EXP_AGENT_HOST", "127.0.0.1"))
    parser.add_argument(
        "--port", type=int, default=int(os.environ.get("EXP_AGENT_PORT", "0"))
    )
    parser.add_argument("--lock", default=None)
    parser.add_argument("--workers", type=int, default=DEFAULT_WORKERS)
    parser.add_argument("--boot-timeout", type=float, default=DEFAULT_BOOT_TIMEOUT_S)
    parser.add_argument(
        "--allow-models",
        dest="allow_models",
        action="store_true",
        default=True,
        help="use a real sentence-transformers model (default)",
    )
    parser.add_argument(
        "--no-models",
        dest="allow_models",
        action="store_false",
        help="force the deterministic hash fixture (offline)",
    )
    parser.add_argument(
        "--no-decision-model",
        dest="allow_decision_model",
        action="store_false",
        help="disable the real decision adapter (/select returns 503)",
    )
    parser.add_argument(
        "--decision-context-chars",
        type=int,
        default=DEFAULT_DECISION_CONTEXT_CHARS,
    )
    parser.add_argument("--no-wait", action="store_true")
    args = parser.parse_args(argv)

    service = ExperienceService(
        args.db,
        host=args.host,
        port=args.port,
        workers=args.workers,
        lock_path=args.lock,
        allow_models=args.allow_models,
        allow_decision_model=args.allow_decision_model,
        decision_context_chars=args.decision_context_chars,
        boot_timeout_s=args.boot_timeout,
    )
    service.start(wait=not args.no_wait)
    print(json.dumps(service.info(), ensure_ascii=False))
    sys.stdout.flush()
    try:
        while True:
            time.sleep(1.0)
    except KeyboardInterrupt:
        pass
    finally:
        service.stop()
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
