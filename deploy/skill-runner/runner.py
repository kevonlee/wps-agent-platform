#!/usr/bin/env python3
"""Long-lived Python Skill Runner service.

One container hosts a bounded worker pool; each request runs a skill script in
an isolated temporary directory with process/subprocess resource limits.
"""
from __future__ import annotations

import json
import os
import re
import resource
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

CACHE_ROOT = Path(os.environ.get("SKILL_CACHE_ROOT", "/skill-cache")).resolve()
MAX_WORKERS = max(1, int(os.environ.get("SKILL_RUNNER_MAX_WORKERS", "16")))
DEFAULT_TIMEOUT_MS = max(1000, int(os.environ.get("SKILL_RUNNER_DEFAULT_TIMEOUT_MS", "15000")))
MAX_TIMEOUT_MS = max(DEFAULT_TIMEOUT_MS, int(os.environ.get("SKILL_RUNNER_MAX_TIMEOUT_MS", "60000")))
PORT = max(1, int(os.environ.get("SKILL_RUNNER_PORT", "8130")))
AUTH_TOKEN = os.environ.get("SKILL_RUNNER_TOKEN", "")
MAX_STDOUT_BYTES = 64 * 1024
MAX_STDERR_BYTES = 64 * 1024
MAX_STDIN_BYTES = 64 * 1024
MAX_ARGS = 50
MAX_ARG_CHARS = 4096
MAX_BODY_BYTES = 2 * 1024 * 1024
CACHE_KEY_RE = re.compile(r"^[A-Za-z0-9._-]{1,160}$")
CONTEXT_ENV = {
    "runId": "SKILL_RUN_ID",
    "userId": "SKILL_USER_ID",
    "appId": "SKILL_APP_ID",
    "conversationId": "SKILL_CONVERSATION_ID",
}


def log(message: str) -> None:
    print(f"[skill-runner] {message}", file=sys.stderr, flush=True)


def read_limited(stream, limit: int) -> tuple[bytes, bool]:
    data = bytearray()
    truncated = False
    while True:
        chunk = stream.read(8192)
        if not chunk:
            break
        remaining = limit - len(data)
        if remaining <= 0:
            truncated = True
            continue
        if len(chunk) > remaining:
            data.extend(chunk[:remaining])
            truncated = True
        else:
            data.extend(chunk)
    return bytes(data), truncated


def safe_relative_path(value: object, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field} 必须是非空字符串")
    normalized = value.replace("\\", "/").strip()
    if normalized.startswith("/") or "\x00" in normalized:
        raise ValueError(f"{field} 路径非法")
    parts = normalized.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise ValueError(f"{field} 路径非法")
    return "/".join(parts)


def list_artifacts(workdir: Path, excluded: set[str]) -> list[dict[str, object]]:
    result: list[dict[str, object]] = []
    for current, dirs, files in os.walk(workdir):
        if len(result) >= 100:
            break
        rel_dir = Path(current).relative_to(workdir)
        if len(rel_dir.parts) > 4:
            dirs[:] = []
            continue
        for filename in sorted(files):
            if len(result) >= 100:
                break
            full = Path(current) / filename
            relative = str(full.relative_to(workdir)).replace("\\", "/")
            if relative in excluded or filename == ".ready":
                continue
            try:
                result.append({"path": relative, "size": full.stat().st_size})
            except OSError:
                continue
    return sorted(result, key=lambda item: str(item["path"]))


def chmod_tree(root: Path) -> None:
    for current, dirs, files in os.walk(root):
        try:
            os.chmod(current, 0o777)
        except OSError:
            pass
        for directory in dirs:
            try:
                os.chmod(os.path.join(current, directory), 0o777)
            except OSError:
                pass
        for filename in files:
            try:
                os.chmod(os.path.join(current, filename), 0o666)
            except OSError:
                pass


def set_child_limits(timeout_seconds: int) -> None:
    try:
        resource.setrlimit(resource.RLIMIT_CPU, (timeout_seconds + 1, timeout_seconds + 1))
    except (ValueError, OSError):
        pass
    try:
        resource.setrlimit(resource.RLIMIT_AS, (512 * 1024 * 1024, 512 * 1024 * 1024))
    except (ValueError, OSError):
        pass
    try:
        resource.setrlimit(resource.RLIMIT_FSIZE, (64 * 1024 * 1024, 64 * 1024 * 1024))
    except (ValueError, OSError):
        pass
    try:
        resource.setrlimit(resource.RLIMIT_NOFILE, (128, 128))
    except (ValueError, OSError):
        pass


def execute_job(payload: dict[str, object]) -> dict[str, object]:
    started = time.monotonic()
    cache_key = payload.get("cache_key")
    if not isinstance(cache_key, str) or not CACHE_KEY_RE.match(cache_key) or ".." in cache_key:
        return {"ok": False, "error_code": "INVALID_CACHE_KEY", "error_message": "cache_key 非法"}
    try:
        script = safe_relative_path(payload.get("script"), "script")
    except ValueError as error:
        return {"ok": False, "error_code": "INVALID_ARGUMENTS", "error_message": str(error)}
    if not script.endswith(".py"):
        return {"ok": False, "error_code": "INVALID_ARGUMENTS", "error_message": "只允许执行 .py 脚本"}

    skill_dir = (CACHE_ROOT / cache_key).resolve()
    if not str(skill_dir).startswith(str(CACHE_ROOT) + os.sep) or not skill_dir.is_dir():
        return {"ok": False, "error_code": "SKILL_PACKAGE_NOT_READY", "error_message": "Skill 包缓存不存在"}
    source_script = skill_dir / Path(script)
    if not source_script.is_file():
        return {"ok": False, "error_code": "SKILL_SCRIPT_MISSING", "error_message": f"Skill 脚本不存在：{script}"}

    raw_args = payload.get("args", [])
    if not isinstance(raw_args, list) or len(raw_args) > MAX_ARGS or any(not isinstance(item, str) or len(item) > MAX_ARG_CHARS or "\x00" in item for item in raw_args):
        return {"ok": False, "error_code": "INVALID_ARGUMENTS", "error_message": "args 必须是字符串数组"}
    args = list(raw_args)
    raw_stdin = payload.get("stdin", "")
    if not isinstance(raw_stdin, str):
        return {"ok": False, "error_code": "INVALID_ARGUMENTS", "error_message": "stdin 必须是字符串"}
    stdin_bytes = raw_stdin.encode("utf-8")
    if len(stdin_bytes) > MAX_STDIN_BYTES:
        return {"ok": False, "error_code": "INVALID_ARGUMENTS", "error_message": "stdin 超过大小限制"}
    raw_timeout = payload.get("timeout_ms", DEFAULT_TIMEOUT_MS)
    if not isinstance(raw_timeout, (int, float)):
        raw_timeout = DEFAULT_TIMEOUT_MS
    timeout_ms = max(1000, min(MAX_TIMEOUT_MS, int(raw_timeout)))
    timeout_seconds = max(1, (timeout_ms + 999) // 1000)

    raw_context = payload.get("context", {})
    context = raw_context if isinstance(raw_context, dict) else {}
    env: dict[str, str] = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": "/tmp",
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONUNBUFFERED": "1",
    }
    for key, env_name in CONTEXT_ENV.items():
        value = context.get(key)
        if isinstance(value, str) and value.strip():
            env[env_name] = value.strip().replace("\n", " ").replace("\r", " ")[:300]
    for key in ("skill_name", "skill_version", "skill_id"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            env_name = "SKILL_" + key[6:].upper() if key.startswith("skill_") else key.upper()
            env[env_name] = value.strip().replace("\n", " ").replace("\r", " ")[:300]

    skill_files: set[str] = set()
    for current, _dirs, files in os.walk(skill_dir):
        for filename in files:
            skill_files.add(str((Path(current) / filename).relative_to(skill_dir)).replace("\\", "/"))

    workdir = Path(tempfile.mkdtemp(prefix="wps-skill-", dir="/tmp"))
    stdout_chunks: list[bytes] = []
    stderr_chunks: list[bytes] = []
    timed_out = False
    truncated_stdout = False
    truncated_stderr = False
    exit_code: int | None = None
    signal_name: str | None = None
    try:
        shutil.copytree(skill_dir, workdir, dirs_exist_ok=True, symlinks=False, ignore=shutil.ignore_patterns(".ready"))
        chmod_tree(workdir)
        script_path = workdir / Path(script)
        proc = subprocess.Popen(
            [sys.executable, str(script_path), *args],
            cwd=str(workdir),
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
            preexec_fn=lambda: set_child_limits(timeout_seconds),
        )

        def collect(stream, chunks: list[bytes], limit: int) -> bool:
            data, truncated = read_limited(stream, limit)
            chunks.append(data)
            return truncated

        stdout_result: list[bool] = []
        stderr_result: list[bool] = []
        stdout_thread = threading.Thread(target=lambda: stdout_result.append(collect(proc.stdout, stdout_chunks, MAX_STDOUT_BYTES)), daemon=True)
        stderr_thread = threading.Thread(target=lambda: stderr_result.append(collect(proc.stderr, stderr_chunks, MAX_STDERR_BYTES)), daemon=True)
        stdout_thread.start()
        stderr_thread.start()
        try:
            assert proc.stdin is not None
            if stdin_bytes:
                proc.stdin.write(stdin_bytes)
            proc.stdin.close()
        except (BrokenPipeError, OSError):
            pass
        try:
            exit_code = proc.wait(timeout=timeout_ms / 1000.0)
        except subprocess.TimeoutExpired:
            timed_out = True
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            exit_code = proc.wait()
        stdout_thread.join(timeout=2)
        stderr_thread.join(timeout=2)
        truncated_stdout = stdout_result[0] if stdout_result else False
        truncated_stderr = stderr_result[0] if stderr_result else False
        if exit_code is not None and exit_code < 0:
            try:
                signal_name = signal.Signals(-exit_code).name
            except ValueError:
                signal_name = str(-exit_code)
        artifacts = list_artifacts(workdir, skill_files | {".ready"})
    except Exception as error:  # noqa: BLE001 - runner must return structured failure
        log(f"execution error: {error}")
        return {"ok": False, "error_code": "SKILL_RUNNER_ERROR", "error_message": str(error)[:500]}
    finally:
        shutil.rmtree(workdir, ignore_errors=True)

    stdout = b"".join(stdout_chunks).decode("utf-8", errors="replace")
    stderr = b"".join(stderr_chunks).decode("utf-8", errors="replace")
    duration_ms = int((time.monotonic() - started) * 1000)
    ok = exit_code == 0 and not timed_out
    return {
        "ok": ok,
        "exit_code": exit_code,
        "signal": signal_name,
        "stdout": stdout,
        "stderr": stderr,
        "duration_ms": duration_ms,
        "timed_out": timed_out,
        "truncated": truncated_stdout or truncated_stderr,
        "artifacts": artifacts,
    }


class PoolHTTPServer(HTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address, handler_class, workers: int):
        super().__init__(server_address, handler_class)
        self.request_queue_size = 256
        self.pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="skill-worker")

    def process_request(self, request, client_address) -> None:
        self.pool.submit(self._process_request, request, client_address)

    def _process_request(self, request, client_address) -> None:
        try:
            self.finish_request(request, client_address)
        except Exception:  # noqa: BLE001 - keep worker alive
            self.handle_error(request, client_address)
        finally:
            self.shutdown_request(request)

    def server_close(self) -> None:
        super().server_close()
        self.pool.shutdown(wait=False, cancel_futures=True)


class RunnerHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "wps-skill-runner/1.0"

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        if os.environ.get("SKILL_RUNNER_ACCESS_LOG", "") == "1":
            log(format % args)

    def send_json(self, status: int, payload: dict[str, object]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = True

    def authorized(self) -> bool:
        if not AUTH_TOKEN:
            return True
        return self.headers.get("X-Skill-Runner-Token", "") == AUTH_TOKEN

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/healthz":
            self.send_json(200, {"ok": True, "service": "wps-skill-runner", "workers": MAX_WORKERS, "cache_root": str(CACHE_ROOT)})
            return
        self.send_json(404, {"ok": False, "error_code": "NOT_FOUND", "error_message": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/execute":
            self.send_json(404, {"ok": False, "error_code": "NOT_FOUND", "error_message": "not found"})
            return
        if not self.authorized():
            self.send_json(401, {"ok": False, "error_code": "UNAUTHORIZED", "error_message": "invalid runner token"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY_BYTES:
            self.send_json(413, {"ok": False, "error_code": "INVALID_BODY", "error_message": "invalid request body size"})
            return
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            if not isinstance(payload, dict):
                raise ValueError("payload must be object")
        except (ValueError, UnicodeDecodeError) as error:
            self.send_json(400, {"ok": False, "error_code": "INVALID_JSON", "error_message": str(error)})
            return
        result = execute_job(payload)
        self.send_json(200, result)


def main() -> None:
    if not CACHE_ROOT.is_dir():
        log(f"warning: cache root does not exist yet: {CACHE_ROOT}")
    server = PoolHTTPServer(("0.0.0.0", PORT), RunnerHandler, MAX_WORKERS)
    log(f"listening on 0.0.0.0:{PORT}, workers={MAX_WORKERS}, cache_root={CACHE_ROOT}")
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
