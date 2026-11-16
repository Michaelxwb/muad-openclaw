#!/usr/bin/env python3
"""Read-only exporter for muad-openclaw Pod memory and session data.

The exporter never writes to the Console DB or the runtime State PVC.  It
reads the Console SQLite database, mounts one State PVC at a time read-only
(Kubernetes) or mounts the state volume read-only (Docker), streams an
allowlisted set of files, and writes a local dataset with a manifest.

Python 3.7+ (3.9+ recommended), standard library only.
"""

from __future__ import annotations

import argparse
import fnmatch
import hashlib
import json
import os
import re
import shlex
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid
from collections import deque
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

SCRIPT_VERSION = "2026-11-13.2"
PROFILE_FILES = ("USER.md", "IDENTITY.md", "AGENTS.md", "SOUL.md", "TOOLS.md", "HEARTBEAT.md")
SESSION_EXCLUDES = ("*.trajectory.jsonl",)
READER_LABEL = "app=muad-memory-export"
DEFAULT_READER_IMAGE = "busybox:latest"
MEMORY_HEADER_RE = re.compile(r"^- \*\*(Session Key|Session ID|Source)\*\*:\s*(.+?)\s*$", re.M)
SESSION_TITLE_RE = re.compile(r"^# Session:\s*(.+?)\s*$", re.M)
USER_LINE_RE = re.compile(r"^user:\s*(.*)$", re.M)
ASSISTANT_LINE_RE = re.compile(r"^assistant:\s*", re.M)
H2_RE = re.compile(r"^##\s+(.+?)\s*$", re.M)


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------


def eprint(*args: object) -> None:
    print(*args, file=sys.stderr)


def iso(value: Any) -> str | None:
    """Best-effort conversion of epoch millis / ISO strings to UTC ISO."""
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)):
        # OpenClaw stores millisecond epochs.
        seconds = value / 1000 if value > 10_000_000_000 else value
        return datetime.fromtimestamp(seconds, tz=timezone.utc).isoformat()
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        if text.isdigit():
            return iso(int(text))
        try:
            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return text
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc).isoformat()
    return str(value)


def parse_gmt8(value: str) -> str | None:
    """Parse the `# Session: 2026-10-17 21:16:34 GMT+8` header."""
    match = re.match(r"(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) GMT([+-])(\d{1,2})(?::?(\d{2}))?", value)
    if not match:
        return None
    base, sign, hours, minutes = match.groups()
    offset = f"{sign}{int(hours):02d}{int(minutes or 0):02d}"
    try:
        parsed = datetime.strptime(base + " " + offset, "%Y-%m-%d %H:%M:%S %z")
    except ValueError:
        return None
    return parsed.astimezone(timezone.utc).isoformat()


def sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def mask_id(value: str | None) -> str | None:
    if not value:
        return value
    text = str(value)
    if len(text) <= 8:
        return "***"
    return text[:4] + "***" + text[-4:]


def stable_hash(value: str | None) -> str | None:
    if not value:
        return None
    return "sha256:" + sha256_text(str(value))[:16]


def safe_name(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "_", value).strip("._") or "unknown"


def strip_prefix(value: str, prefix: str) -> str:
    """`str.removeprefix` without requiring Python 3.9."""
    return value[len(prefix) :] if value.startswith(prefix) else value


def remove_file(path: Path) -> None:
    """`Path.unlink(missing_ok=True)` without requiring Python 3.8."""
    try:
        path.unlink()
    except FileNotFoundError:
        pass


def write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.chmod(path, 0o600)


def write_jsonl(path: Path, rows: Iterable[dict[str, Any]]) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    count = 0
    with path.open("w", encoding="utf-8") as handle:
        for row in rows:
            handle.write(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n")
            count += 1
    os.chmod(path, 0o600)
    return count


def run_cmd(args: list[str], *, input_text: str | None = None) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(args, input=input_text, text=True, capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(
            f"command failed ({proc.returncode}): {' '.join(shlex.quote(a) for a in args)}\n"
            f"stderr: {proc.stderr.strip()[:4000]}"
        )
    return proc


def run_binary(args: list[str], output: Path) -> None:
    with output.open("wb") as handle:
        proc = subprocess.run(args, stdout=handle, stderr=subprocess.PIPE)
    if proc.returncode != 0:
        raise RuntimeError(
            f"command failed ({proc.returncode}): {' '.join(shlex.quote(a) for a in args)}\n"
            f"stderr: {proc.stderr.decode('utf-8', 'replace')[:4000]}"
        )


# ---------------------------------------------------------------------------
# Console SQLite (safe allowlist; no LLM keys, no encrypted tokens)
# ---------------------------------------------------------------------------


def open_console_db(path: Path) -> sqlite3.Connection:
    try:
        connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    except sqlite3.Error:
        connection = sqlite3.connect(path)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA query_only=ON")
    connection.execute("PRAGMA busy_timeout=5000")
    return connection


def fetch_rows(connection: sqlite3.Connection, sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
    return [dict(row) for row in connection.execute(sql, params).fetchall()]


def load_console(path: Path) -> dict[str, Any]:
    """Load only non-secret Console tables/columns."""
    connection = open_console_db(path)
    try:
        pods = fetch_rows(
            connection,
            "SELECT pod_id, display_name, state, max_users, created_at, updated_at FROM pods ORDER BY pod_id",
        )
        users = fetch_rows(
            connection,
            "SELECT human_user_id, pod_id, model_config_id, display_name, agent_id, browser_profile, "
            "status, created_at, updated_at FROM human_users ORDER BY human_user_id",
        )
        identities = fetch_rows(
            connection,
            "SELECT identity_id, human_user_id, channel, openclaw_channel, account_id, external_id, "
            "external_id_type, peer_kind, status FROM user_identities ORDER BY identity_id",
        )
        models = fetch_rows(
            connection,
            "SELECT model_config_id, display_name, provider, model FROM llm_model_configs ORDER BY model_config_id",
        )
        skills = fetch_rows(
            connection,
            "SELECT execution_id, pod_id, human_user_id, agent_id, skill_name, skill_scope, "
            "started_at, created_at FROM skill_execution_records ORDER BY created_at",
        )
        tasks = fetch_rows(
            connection,
            "SELECT task_id, pod_id, human_user_id, agent_id, skill_name, status, submitted_at, "
            "started_at, ended_at FROM long_task_tasks ORDER BY submitted_at",
        )
    finally:
        connection.close()
    return {
        "pods": pods,
        "human_users": users,
        "user_identities": identities,
        "llm_models": models,
        "skill_executions": skills,
        "long_tasks": tasks,
    }


def redact_console(console: dict[str, Any], *, include_names: bool, include_external_ids: bool) -> dict[str, Any]:
    users_by_id = {row["human_user_id"]: row for row in console["human_users"]}
    pods = []
    for row in console["pods"]:
        pods.append(
            {
                "pod_id": row["pod_id"],
                "display_name": row["display_name"] if include_names else mask_id(row["display_name"]),
                "state": row["state"],
                "max_users": row["max_users"],
                "created_at": iso(row["created_at"]),
                "updated_at": iso(row["updated_at"]),
            }
        )
    users = []
    for row in console["human_users"]:
        users.append(
            {
                "human_user_id": row["human_user_id"],
                "pod_id": row["pod_id"],
                "model_config_id": row["model_config_id"],
                "display_name": row["display_name"] if include_names else mask_id(row["display_name"]),
                "agent_id": row["agent_id"],
                "browser_profile": row["browser_profile"],
                "status": row["status"],
                "created_at": iso(row["created_at"]),
                "updated_at": iso(row["updated_at"]),
            }
        )
    identities = []
    for row in console["user_identities"]:
        identities.append(
            {
                "identity_id": row["identity_id"],
                "human_user_id": row["human_user_id"],
                "channel": row["channel"],
                "openclaw_channel": row["openclaw_channel"],
                "account_id": row["account_id"],
                "external_id": row["external_id"] if include_external_ids else mask_id(row["external_id"]),
                "external_id_hash": stable_hash(row["external_id"]),
                "external_id_type": row["external_id_type"],
                "peer_kind": row["peer_kind"],
                "status": row["status"],
                "human_user_name": (
                    (users_by_id.get(row["human_user_id"]) or {}).get("display_name")
                    if include_names
                    else mask_id((users_by_id.get(row["human_user_id"]) or {}).get("display_name"))
                ),
            }
        )
    return {
        "pods": pods,
        "human_users": users,
        "user_identities": identities,
        "llm_models": console["llm_models"],  # no API keys were selected
        "skill_executions": console["skill_executions"],
        "long_tasks": console["long_tasks"],
    }


# ---------------------------------------------------------------------------
# Read-only state readers
# ---------------------------------------------------------------------------


def pvc_name(pod_id: str) -> str:
    return f"muad-oc-{pod_id}-state"


def volume_name(pod_id: str) -> str:
    return f"muad-oc-{pod_id}-state"


class StateReader:
    """Reads an allowlisted tree from one Pod State volume."""

    def list_paths(self, candidates: list[str]) -> list[str]:
        raise NotImplementedError

    def list_entries(self, directory: str) -> list[str]:
        raise NotImplementedError

    def stream_tar(self, paths: list[str], destination: Path, excludes: tuple[str, ...]) -> None:
        raise NotImplementedError

    def close(self) -> None:
        raise NotImplementedError

    def __exit__(self, exc_type: object, exc: object, tb: object) -> bool:
        self.close()
        return False


class K8sReader(StateReader):
    def __init__(
        self,
        *,
        context: str | None,
        namespace: str,
        pod_id: str,
        image: str,
        reader_user: int,
        keep: bool,
        timeout: int,
        node_name: str | None = None,
    ) -> None:
        self.context = context
        self.namespace = namespace
        self.pod_id = pod_id
        self.claim = pvc_name(pod_id)
        self.image = image
        self.reader_user = reader_user
        self.keep = keep
        self.timeout = timeout
        self.node_name = node_name
        self.name = f"muad-memory-export-{pod_id}-{uuid.uuid4().hex[:8]}"
        self._kubectl = ["kubectl"] + (["--context", context] if context else []) + ["-n", namespace]

    def _find_runtime_node(self) -> str | None:
        """Pin the reader to the node that already has the RWO State PVC."""
        prefix = f"muad-oc-{self.pod_id}"
        proc = run_cmd(self._kubectl + ["get", "pods", "-o", "json"])
        payload = json.loads(proc.stdout)
        for pod in payload.get("items", []):
            name = (pod.get("metadata") or {}).get("name") or ""
            phase = (pod.get("status") or {}).get("phase")
            if (
                (name == prefix or name.startswith(prefix + "-"))
                and "muad-memory-export" not in name
                and phase == "Running"
            ):
                node = (pod.get("spec") or {}).get("nodeName")
                if node:
                    return node
        return None

    def __enter__(self) -> "K8sReader":
        manifest = {
            "apiVersion": "v1",
            "kind": "Pod",
            "metadata": {
                "name": self.name,
                "namespace": self.namespace,
                "labels": {"app": "muad-memory-export"},
            },
            "spec": {
                "restartPolicy": "Never",
                "automountServiceAccountToken": False,
                "securityContext": {
                    "runAsNonRoot": self.reader_user != 0,
                    "runAsUser": self.reader_user,
                    "runAsGroup": self.reader_user,
                    "seccompProfile": {"type": "RuntimeDefault"},
                },
                "containers": [
                    {
                        "name": "reader",
                        "image": self.image,
                        "imagePullPolicy": "IfNotPresent",
                        "command": ["sh", "-c", "sleep 3600"],
                        "volumeMounts": [{"name": "state", "mountPath": "/state", "readOnly": True}],
                        "resources": {
                            "requests": {"cpu": "10m", "memory": "32Mi"},
                            "limits": {"cpu": "200m", "memory": "256Mi"},
                        },
                    }
                ],
                "volumes": [
                    {
                        "name": "state",
                        "persistentVolumeClaim": {"claimName": self.claim, "readOnly": True},
                    }
                ],
            },
        }
        node = self.node_name or self._find_runtime_node()
        if node:
            manifest["spec"]["nodeName"] = node
        run_cmd(self._kubectl + ["apply", "-f", "-"], input_text=json.dumps(manifest))
        deadline = time.time() + self.timeout
        while True:
            proc = subprocess.run(
                self._kubectl + ["get", "pod", self.name, "-o", "json"],
                text=True,
                capture_output=True,
            )
            if proc.returncode == 0:
                payload = json.loads(proc.stdout)
                phase = payload.get("status", {}).get("phase")
                conditions = payload.get("status", {}).get("conditions") or []
                if phase == "Running" and any(c.get("type") == "Ready" and c.get("status") == "True" for c in conditions):
                    return self
                if phase in {"Failed", "Succeeded"}:
                    raise RuntimeError(f"reader pod {self.name} ended in phase {phase}")
            if time.time() > deadline:
                describe = subprocess.run(
                    self._kubectl + ["describe", "pod", self.name],
                    text=True,
                    capture_output=True,
                )
                hint = ""
                if "already mounted" in describe.stdout or "FailedMount" in describe.stdout:
                    hint = (
                        "\nHint: this State PVC cannot be mounted into a second Pod "
                        "(RWO/LVM CSI). Use --driver k8s-exec to read through the running "
                        "muad-oc-<pod> Pod instead."
                    )
                raise RuntimeError(
                    f"reader pod {self.name} did not become ready\n{describe.stdout[-4000:]}{hint}"
                )
            time.sleep(2)

    def list_paths(self, candidates: list[str]) -> list[str]:
        script = (
            "cd /state || exit 1; for p in "
            + " ".join(shlex.quote(p) for p in candidates)
            + "; do if [ -e \"$p\" ]; then printf '%s\\n' \"$p\"; fi; done; exit 0"
        )
        proc = run_cmd(self._kubectl + ["exec", self.name, "--", "sh", "-c", script])
        return [line.strip() for line in proc.stdout.splitlines() if line.strip()]

    def list_entries(self, directory: str) -> list[str]:
        script = f"ls -1 {shlex.quote(directory)} 2>/dev/null || true"
        proc = run_cmd(self._kubectl + ["exec", self.name, "--", "sh", "-c", script])
        return [line.strip() for line in proc.stdout.splitlines() if line.strip()]

    def stream_tar(self, paths: list[str], destination: Path, excludes: tuple[str, ...]) -> None:
        destination.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(prefix="muad-state-", suffix=".tar", delete=False) as handle:
            archive = Path(handle.name)
        try:
            args = self._kubectl + ["exec", self.name, "--", "tar", "-C", "/state", "-cf", "-"]
            args.extend(f"--exclude={pattern}" for pattern in excludes)
            args.extend(paths)
            run_binary(args, archive)
            safe_extract(archive, destination)
        finally:
            remove_file(archive)

    def close(self) -> None:
        if not self.keep:
            subprocess.run(
                self._kubectl + ["delete", "pod", self.name, "--ignore-not-found", "--wait=false"],
                text=True,
                capture_output=True,
            )


class K8sExecReader(StateReader):
    """Read the State volume through the already-running runtime Pod.

    Some CSI drivers (for example the LVM local CSI in the internal test
    cluster) cannot mount the same RWO ext4 volume into a second Pod, even
    read-only.  In that case we exec into the existing runtime Pod instead of
    creating a reader Pod.
    """

    def __init__(
        self,
        *,
        context: str | None,
        namespace: str,
        pod_id: str,
        container: str | None,
        remote_state_dir: str,
        timeout: int,
    ) -> None:
        self.namespace = namespace
        self.pod_id = pod_id
        self.container = container
        self.remote_state_dir = remote_state_dir.rstrip("/") or "/"
        self.timeout = timeout
        self.pod: str | None = None
        self._kubectl = ["kubectl"] + (["--context", context] if context else []) + ["-n", namespace]

    def _find_runtime_pod(self) -> dict[str, Any]:
        prefix = f"muad-oc-{self.pod_id}"
        proc = run_cmd(self._kubectl + ["get", "pods", "-o", "json"])
        payload = json.loads(proc.stdout)
        matches = []
        for pod in payload.get("items", []):
            name = (pod.get("metadata") or {}).get("name") or ""
            phase = (pod.get("status") or {}).get("phase")
            if (
                (name == prefix or name.startswith(prefix + "-"))
                and "muad-memory-export" not in name
                and phase == "Running"
            ):
                matches.append(pod)
        if not matches:
            raise RuntimeError(f"no running runtime pod found for {prefix} (namespace={self.namespace})")
        matches.sort(key=lambda item: (item.get("metadata") or {}).get("creationTimestamp") or "")
        return matches[-1]

    def _pick_container(self, pod: dict[str, Any]) -> str:
        if self.container:
            return self.container
        containers = (pod.get("spec") or {}).get("containers") or []
        for container in containers:
            for mount in container.get("volumeMounts") or []:
                mount_path = (mount.get("mountPath") or "").rstrip("/") or "/"
                if mount_path == self.remote_state_dir or self.remote_state_dir.startswith(mount_path + "/"):
                    return container.get("name")
        if not containers:
            raise RuntimeError(f"runtime pod {self.pod} has no containers")
        return containers[0].get("name")

    def __enter__(self) -> "K8sExecReader":
        pod = self._find_runtime_pod()
        self.pod = (pod.get("metadata") or {}).get("name")
        self.container = self._pick_container(pod)
        script = (
            f"test -d {shlex.quote(self.remote_state_dir)} && "
            "command -v tar >/dev/null 2>&1"
        )
        run_cmd(self._kubectl + ["exec", self.pod, "-c", self.container, "--", "sh", "-c", script])
        return self

    def list_paths(self, candidates: list[str]) -> list[str]:
        script = (
            f"cd {shlex.quote(self.remote_state_dir)} || exit 1; "
            "for p in " + " ".join(shlex.quote(p) for p in candidates) + "; "
            "do if [ -e \"$p\" ]; then printf '%s\\n' \"$p\"; fi; done; exit 0"
        )
        proc = run_cmd(self._kubectl + ["exec", self.pod, "-c", self.container, "--", "sh", "-c", script])
        return [line.strip() for line in proc.stdout.splitlines() if line.strip()]

    def list_entries(self, directory: str) -> list[str]:
        relative = strip_prefix(directory, "/state").lstrip("/")
        target = self.remote_state_dir + (("/" + relative) if relative else "")
        proc = run_cmd(
            self._kubectl
            + [
                "exec",
                self.pod,
                "-c",
                self.container,
                "--",
                "sh",
                "-c",
                f"ls -1 {shlex.quote(target)} 2>/dev/null || true",
            ]
        )
        return [line.strip() for line in proc.stdout.splitlines() if line.strip()]

    def stream_tar(self, paths: list[str], destination: Path, excludes: tuple[str, ...]) -> None:
        destination.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(prefix="muad-state-", suffix=".tar", delete=False) as handle:
            archive = Path(handle.name)
        try:
            args = self._kubectl + [
                "exec",
                self.pod,
                "-c",
                self.container,
                "--",
                "tar",
                "-C",
                self.remote_state_dir,
                "-cf",
                "-",
            ]
            args.extend(f"--exclude={pattern}" for pattern in excludes)
            args.extend(paths)
            run_binary(args, archive)
            safe_extract(archive, destination)
        finally:
            remove_file(archive)

    def close(self) -> None:
        # Never delete or restart the running runtime Pod.
        return None


class DockerReader(StateReader):
    def __init__(self, *, pod_id: str, image: str, keep: bool, user: int) -> None:
        self.volume = volume_name(pod_id)
        self.image = image
        self.keep = keep
        self.user = user
        self.container = f"muad-memory-export-{pod_id}-{uuid.uuid4().hex[:8]}"

    def __enter__(self) -> "DockerReader":
        run_cmd(["docker", "volume", "inspect", self.volume])
        return self

    def _run(self, args: list[str]) -> subprocess.CompletedProcess[str]:
        return run_cmd(["docker", "run", "--rm", "--user", f"{self.user}:{self.user}", "-v", f"{self.volume}:/state:ro", self.image, *args])

    def list_paths(self, candidates: list[str]) -> list[str]:
        script = (
            "cd /state || exit 1; for p in "
            + " ".join(shlex.quote(p) for p in candidates)
            + "; do if [ -e \"$p\" ]; then printf '%s\\n' \"$p\"; fi; done; exit 0"
        )
        proc = self._run(["sh", "-c", script])
        return [line.strip() for line in proc.stdout.splitlines() if line.strip()]

    def list_entries(self, directory: str) -> list[str]:
        proc = self._run(["sh", "-c", f"ls -1 {shlex.quote(directory)} 2>/dev/null || true"])
        return [line.strip() for line in proc.stdout.splitlines() if line.strip()]

    def stream_tar(self, paths: list[str], destination: Path, excludes: tuple[str, ...]) -> None:
        destination.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(prefix="muad-state-", suffix=".tar", delete=False) as handle:
            archive = Path(handle.name)
        try:
            args = ["docker", "run", "--rm", "--user", f"{self.user}:{self.user}", "-v", f"{self.volume}:/state:ro", self.image, "tar", "-C", "/state", "-cf", "-"]
            args.extend(f"--exclude={pattern}" for pattern in excludes)
            args.extend(paths)
            run_binary(args, archive)
            safe_extract(archive, destination)
        finally:
            remove_file(archive)

    def close(self) -> None:
        # docker run --rm cleans up; nothing persistent to remove.
        return None


class LocalReader(StateReader):
    """Read a State directory that is already mounted in this process."""

    def __init__(self, *, state_dir: Path) -> None:
        self.state_dir = state_dir

    def __enter__(self) -> "LocalReader":
        if not self.state_dir.is_dir():
            raise RuntimeError(f"state dir not found: {self.state_dir}")
        return self

    def list_paths(self, candidates: list[str]) -> list[str]:
        return [candidate for candidate in candidates if (self.state_dir / candidate).exists()]

    def list_entries(self, directory: str) -> list[str]:
        relative = strip_prefix(directory, "/state").lstrip("/")
        target = self.state_dir / relative if relative else self.state_dir
        if not target.is_dir():
            return []
        return sorted(item.name for item in target.iterdir())

    def stream_tar(self, paths: list[str], destination: Path, excludes: tuple[str, ...]) -> None:
        destination.mkdir(parents=True, exist_ok=True)
        for relative in paths:
            source = self.state_dir / relative
            target = destination / relative
            if source.is_dir():
                shutil.copytree(
                    source,
                    target,
                    dirs_exist_ok=True,
                    ignore=shutil.ignore_patterns(*excludes),
                )
            elif source.is_file() and not any(fnmatch.fnmatch(source.name, pattern) for pattern in excludes):
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source, target)

    def close(self) -> None:
        return None


def safe_extract(archive: Path, destination: Path) -> None:
    destination = destination.resolve()
    with tarfile.open(archive, "r:") as handle:
        for member in handle:
            target = (destination / member.name).resolve()
            if target != destination and destination not in target.parents:
                raise RuntimeError(f"tar member escapes destination: {member.name}")
            if member.issym() or member.islnk():
                continue
            handle.extract(member, destination)


# ---------------------------------------------------------------------------
# Path planning
# ---------------------------------------------------------------------------


def agent_paths(agent_id: str) -> list[str]:
    return [
        # Current deployment layout: workspace-<agent>/...
        f"workspace-{agent_id}/memory",
        *(f"workspace-{agent_id}/{name}" for name in PROFILE_FILES),
        # Older/documented layout: agents/<agent>/agent/...
        f"agents/{agent_id}/agent/memory",
        *(f"agents/{agent_id}/agent/{name}" for name in PROFILE_FILES),
        f"agents/{agent_id}/sessions",
    ]


def main_agent_paths() -> list[str]:
    return [
        "workspace/memory",
        *(f"workspace/{name}" for name in PROFILE_FILES),
        "agents/main/agent/memory",
        *(f"agents/main/agent/{name}" for name in PROFILE_FILES),
        "agents/main/sessions",
    ]


def discover_agents(reader: StateReader) -> list[str]:
    agents: set[str] = set()
    for name in reader.list_entries("/state"):
        if name.startswith("workspace-"):
            agents.add(name[len("workspace-") :])
    for name in reader.list_entries("/state/agents"):
        if name and name != "main":
            agents.add(name)
    return sorted(agents)


def synthetic_pod(pod_id: str) -> dict[str, Any]:
    return {
        "pod_id": pod_id,
        "display_name": pod_id,
        "state": "runtime",
        "max_users": None,
        "created_at": None,
        "updated_at": None,
    }


def discover_runtime_pods(args: argparse.Namespace, known_ids: set[str]) -> list[str]:
    """List `muad-oc-*` Pods from the cluster, including Pods absent from the DB."""
    if args.driver not in {"k8s", "k8s-exec"}:
        return []
    command = ["kubectl"] + (["--context", args.context] if args.context else [])
    command += ["-n", args.namespace, "get", "pods", "-o", "json"]
    proc = run_cmd(command)
    payload = json.loads(proc.stdout)
    pod_ids: set[str] = set()
    for pod in payload.get("items", []):
        name = (pod.get("metadata") or {}).get("name") or ""
        if not name.startswith("muad-oc-"):
            continue
        labels = (pod.get("metadata") or {}).get("labels") or {}
        pod_id = labels.get("muad-pod")
        if not pod_id:
            rest = name[len("muad-oc-") :]
            for known in sorted(known_ids, key=len, reverse=True):
                if rest == known or rest.startswith(known + "-"):
                    pod_id = known
                    break
            if not pod_id:
                pod_id = rest.split("-", 1)[0]
        if pod_id:
            pod_ids.add(pod_id)
    return sorted(pod_ids)


def resolve_pod_id(wanted: str, pod_ids: list[str]) -> str:
    """Accept a logical pod id or a full Kubernetes pod name.

    Examples: `pod01`, `muad-oc-pod01`, and
    `muad-oc-pod01-78757f77c7-pv2cn` all resolve to `pod01`.
    """
    if wanted in pod_ids:
        return wanted
    matches = [
        pod_id
        for pod_id in pod_ids
        if wanted == f"muad-oc-{pod_id}" or wanted.startswith(f"muad-oc-{pod_id}-")
    ]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        raise SystemExit(f"ambiguous pod reference {wanted!r}: {', '.join(sorted(matches))}")
    raise SystemExit(f"unknown pod id {wanted!r}; known ids: {', '.join(sorted(pod_ids))}")


def select_pods(console: dict[str, Any], args: argparse.Namespace) -> list[dict[str, Any]]:
    pods = console["pods"]
    if args.all_pods:
        return pods
    pod_ids = [pod["pod_id"] for pod in pods]
    by_id = {pod["pod_id"]: pod for pod in pods}
    wanted = {resolve_pod_id(value, pod_ids) for value in (args.pod or [])}
    return [by_id[pod_id] for pod_id in sorted(wanted)]


# ---------------------------------------------------------------------------
# Derived dataset
# ---------------------------------------------------------------------------


def parse_memory_document(path: Path, *, pod_id: str, agent_id: str, human_user_id: str | None) -> dict[str, Any]:
    content = path.read_text(encoding="utf-8", errors="replace")
    headers = {key: value.strip() for key, value in MEMORY_HEADER_RE.findall(content)}
    title_match = SESSION_TITLE_RE.search(content)
    session_started_at = parse_gmt8(title_match.group(1)) if title_match else None
    section_match = re.search(r"^## Conversation Summary\s*$", content, re.M)
    summary = content[section_match.end() :].strip() if section_match else content
    sections = H2_RE.findall(content)
    user_turns = [line.strip() for line in USER_LINE_RE.findall(summary) if line.strip()]
    assistant_turns = len(ASSISTANT_LINE_RE.findall(summary))
    session_key = headers.get("Session Key")
    parsed_key = parse_session_key(session_key)
    stat = path.stat()
    return {
        "doc_id": "mem_" + sha256_text(f"{pod_id}/{agent_id}/{path.name}")[:16],
        "pod_id": pod_id,
        "agent_id": agent_id,
        "human_user_id": human_user_id,
        "path": str(path),
        "file_name": path.name,
        "created_at": datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat(),
        "session_started_at": session_started_at,
        "session_key": session_key,
        "session_id": headers.get("Session ID"),
        "source": headers.get("Source"),
        "channel": parsed_key["channel"],
        "peer_kind": parsed_key["peer_kind"],
        "peer": parsed_key["peer"],
        "sections": sections,
        "summary": summary,
        "content": content,
        "content_hash": sha256_text(content),
        "user_turns": user_turns,
        "assistant_turns": assistant_turns,
    }


def parse_session_key(value: str | None) -> dict[str, str | None]:
    if not value:
        return {"agent_id": None, "channel": None, "peer_kind": None, "peer": None}
    parts = value.split(":")
    if len(parts) >= 5 and parts[0] == "agent":
        return {
            "agent_id": parts[1],
            "channel": parts[2],
            "peer_kind": parts[3],
            "peer": ":".join(parts[4:]),
        }
    return {"agent_id": None, "channel": None, "peer_kind": None, "peer": value}


def load_sessions_index(path: Path, *, pod_id: str, agent_id: str, human_user_id: str | None) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    payload = json.loads(path.read_text(encoding="utf-8"))
    rows: list[dict[str, Any]] = []
    by_id: dict[str, dict[str, Any]] = {}
    for session_key, value in payload.items():
        parsed = parse_session_key(session_key)
        row = {
            "pod_id": pod_id,
            "agent_id": parsed["agent_id"] or agent_id,
            "human_user_id": human_user_id,
            "session_key": session_key,
            "session_id": value.get("sessionId"),
            "channel": parsed["channel"],
            "peer_kind": parsed["peer_kind"],
            "peer": parsed["peer"],
            "status": value.get("status"),
            "model": value.get("model"),
            "model_provider": value.get("modelProvider"),
            "started_at": iso(value.get("startedAt")),
            "ended_at": iso(value.get("endedAt")),
            "last_activity_at": iso(value.get("lastActivityAt")),
            "input_tokens": value.get("inputTokens"),
            "output_tokens": value.get("outputTokens"),
            "total_tokens": value.get("totalTokens"),
            "session_file": value.get("sessionFile"),
            "skills": sorted((value.get("skillsSnapshot") or {}).keys()) if isinstance(value.get("skillsSnapshot"), dict) else [],
        }
        rows.append(row)
        if row["session_id"]:
            by_id[row["session_id"]] = row
    return rows, by_id


def message_text(content: Any) -> tuple[str, list[str], bool]:
    if isinstance(content, str):
        return content, [], False
    if isinstance(content, list):
        texts: list[str] = []
        tools: list[str] = []
        has_image = False
        for block in content:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "text" and isinstance(block.get("text"), str):
                texts.append(block["text"])
            elif block.get("type") == "toolCall" and isinstance(block.get("name"), str):
                tools.append(block["name"])
            elif block.get("type") == "image":
                has_image = True
        return "\n".join(texts), tools, has_image
    return "", [], False


def is_test_peer(peer: str | None) -> bool:
    if not peer:
        return False
    return peer.startswith(("smoke", "e2e", "guard", "pgprobe", "longtask", "preflight"))


def parse_session_file(
    path: Path,
    *,
    pod_id: str,
    agent_id: str,
    human_user_id: str | None,
    index_by_id: dict[str, dict[str, Any]],
    memory_by_id: dict[str, dict[str, Any]],
    max_text_chars: int,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    session_id = path.name.split(".jsonl", 1)[0]
    index = index_by_id.get(session_id) or {}
    memory = memory_by_id.get(session_id) or {}
    session_key = index.get("session_key") or memory.get("session_key")
    parsed_key = parse_session_key(session_key)
    messages: list[dict[str, Any]] = []
    recent: deque[dict[str, Any]] = deque(maxlen=4)
    for line_number, line in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
        if not line.strip():
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if event.get("type") == "session":
            if not session_key and event.get("cwd"):
                session_key = None
            continue
        if event.get("type") != "message":
            continue
        message = event.get("message") or {}
        role = message.get("role")
        text, tools, has_image = message_text(message.get("content"))
        text = text.strip()
        if len(text) > max_text_chars:
            text = text[:max_text_chars] + "\n…[truncated]"
        message_id = str(event.get("id") or message.get("id") or f"{session_id}:{line_number}")
        row = {
            "pod_id": pod_id,
            "agent_id": parsed_key["agent_id"] or agent_id,
            "human_user_id": human_user_id,
            "session_key": session_key,
            "session_id": session_id,
            "channel": parsed_key["channel"],
            "peer_kind": parsed_key["peer_kind"],
            "peer": parsed_key["peer"],
            "message_id": message_id,
            "timestamp": iso(event.get("timestamp") or message.get("timestamp")),
            "role": role,
            "text": text,
            "tool_calls": tools,
            "has_image": has_image,
            "source_file": str(path),
        }
        messages.append(row)
        if role == "user":
            blocked = text.startswith("Your message could not be sent:")
            internal = (
                ":longtask:" in (session_key or "")
                or text.startswith("You are executing a background long task")
                or text.startswith("[System]")
            )
            query = {
                **row,
                "query_id": "q_" + sha256_text(f"{session_id}/{message_id}")[:16],
                "kind": "blocked" if blocked else ("internal" if internal else "user"),
                "is_test_peer": is_test_peer(parsed_key["peer"]),
                "context": [
                    {"role": item["role"], "text": item["text"][:1000]}
                    for item in recent
                    if item.get("text")
                ],
                "available_memory_ids": [],
                "available_memory_count": 0,
            }
            messages.append({"__query__": query})  # marker consumed by caller
        recent.append(row)
    queries = [item["__query__"] for item in messages if "__query__" in item]
    messages = [item for item in messages if "__query__" not in item]
    return messages, queries


def attach_available_memory(
    queries: list[dict[str, Any]],
    memory_docs: list[dict[str, Any]],
) -> None:
    by_scope: dict[tuple[str, str, str | None], list[dict[str, Any]]] = {}
    for doc in memory_docs:
        by_scope.setdefault((doc["pod_id"], doc["agent_id"], doc["human_user_id"]), []).append(doc)
    for docs in by_scope.values():
        docs.sort(key=lambda item: item["created_at"])
    for query in queries:
        timestamp = query.get("timestamp")
        if not timestamp:
            continue
        query_dt = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
        docs = by_scope.get((query["pod_id"], query["agent_id"], query["human_user_id"]), [])
        available = []
        for doc in docs:
            if doc.get("session_id") == query.get("session_id"):
                continue  # the summary of the current session is future information
            doc_dt = datetime.fromisoformat(doc["created_at"].replace("Z", "+00:00"))
            if doc_dt < query_dt:
                available.append(doc["doc_id"])
        query["available_memory_ids"] = available
        query["available_memory_count"] = len(available)


# ---------------------------------------------------------------------------
# Export orchestration
# ---------------------------------------------------------------------------


def export_pod(
    *,
    pod: dict[str, Any],
    console: dict[str, Any],
    reader: StateReader,
    out: Path,
    args: argparse.Namespace,
) -> dict[str, Any]:
    pod_id = pod["pod_id"]
    pod_dir = out / "pods" / safe_name(pod_id)
    raw_dir = pod_dir / "raw"
    derived_dir = pod_dir / "derived"
    raw_dir.mkdir(parents=True, exist_ok=True)
    derived_dir.mkdir(parents=True, exist_ok=True)

    users = [row for row in console["human_users"] if row.get("pod_id") == pod_id and row.get("agent_id")]
    identities = [row for row in console["user_identities"] if row.get("human_user_id") in {u["human_user_id"] for u in users}]
    users_by_agent = {row["agent_id"]: row for row in users}

    # The Console DB can contain stale or placeholder agent ids (for example a
    # seeded `attestations` user).  Union it with the workspaces that actually
    # exist in the State volume instead of trusting either source alone.
    agents = sorted(set(users_by_agent) | set(discover_agents(reader)))
    if args.include_main and "main" not in agents:
        agents.append("main")

    paths: list[str] = []
    for agent_id in agents:
        paths.extend(main_agent_paths() if agent_id == "main" else agent_paths(agent_id))
    existing = reader.list_paths(paths)
    if not existing:
        # Single-user Pods keep the memory in the main workspace, not under a
        # per-user workspace-* directory.
        main_paths = main_agent_paths()
        main_existing = reader.list_paths(main_paths)
        if main_existing:
            if "main" not in agents:
                agents.append("main")
            paths, existing = main_paths, main_existing
    if not existing:
        raise RuntimeError(f"no allowlisted state paths found for pod {pod_id}")

    reader.stream_tar(existing, raw_dir, SESSION_EXCLUDES)
    write_json(pod_dir / "pod.json", pod)
    write_json(pod_dir / "users.json", users)
    write_json(pod_dir / "identities.json", identities)

    memory_docs: list[dict[str, Any]] = []
    for path in sorted(raw_dir.glob("workspace-*/memory/*.md")):
        agent_id = strip_prefix(path.parent.parent.name, "workspace-")
        human_user_id = (users_by_agent.get(agent_id) or {}).get("human_user_id")
        memory_docs.append(parse_memory_document(path, pod_id=pod_id, agent_id=agent_id, human_user_id=human_user_id))
    for path in sorted(raw_dir.glob("workspace/memory/*.md")):
        memory_docs.append(parse_memory_document(path, pod_id=pod_id, agent_id="main", human_user_id=None))
    for path in sorted(raw_dir.glob("agents/*/agent/memory/*.md")):
        agent_id = path.parent.parent.parent.name
        human_user_id = (users_by_agent.get(agent_id) or {}).get("human_user_id")
        memory_docs.append(parse_memory_document(path, pod_id=pod_id, agent_id=agent_id, human_user_id=human_user_id))

    # Both layouts can be present during a migration.  Keep one document per
    # (session, content) pair so the derived corpus is not duplicated.
    unique_docs: list[dict[str, Any]] = []
    seen_docs: set[tuple[str | None, str]] = set()
    for doc in memory_docs:
        key = (doc.get("session_id"), doc["content_hash"])
        if key in seen_docs:
            continue
        seen_docs.add(key)
        unique_docs.append(doc)
    memory_docs = unique_docs

    memory_by_id = {doc["session_id"]: doc for doc in memory_docs if doc.get("session_id")}
    session_rows: list[dict[str, Any]] = []
    index_by_id: dict[str, dict[str, Any]] = {}
    for index_path in sorted(raw_dir.glob("agents/*/sessions/sessions.json")):
        agent_id = index_path.parent.parent.name
        human_user_id = (users_by_agent.get(agent_id) or {}).get("human_user_id")
        rows, by_id = load_sessions_index(index_path, pod_id=pod_id, agent_id=agent_id, human_user_id=human_user_id)
        session_rows.extend(rows)
        index_by_id.update(by_id)

    messages: list[dict[str, Any]] = []
    queries: list[dict[str, Any]] = []
    session_files = sorted(
        path
        for path in (raw_dir / "agents").glob("*/sessions/*")
        if path.is_file() and (path.name.endswith(".jsonl") or ".jsonl.reset." in path.name)
    )
    if args.max_sessions:
        session_files = session_files[: args.max_sessions]
    for path in session_files:
        agent_id = path.parent.parent.name
        human_user_id = (users_by_agent.get(agent_id) or {}).get("human_user_id")
        new_messages, new_queries = parse_session_file(
            path,
            pod_id=pod_id,
            agent_id=agent_id,
            human_user_id=human_user_id,
            index_by_id=index_by_id,
            memory_by_id=memory_by_id,
            max_text_chars=args.max_text_chars,
        )
        messages.extend(new_messages)
        queries.extend(new_queries)

    attach_available_memory(queries, memory_docs)

    selected_queries = [
        query
        for query in queries
        if query["kind"] == "user" or (args.include_internal_queries and query["kind"] == "internal")
    ]
    counts = {
        "memory_documents": write_jsonl(derived_dir / "memory_documents.jsonl", memory_docs),
        "sessions": write_jsonl(derived_dir / "sessions_index.jsonl", session_rows),
        "messages": write_jsonl(derived_dir / "messages.jsonl", messages),
        "queries": write_jsonl(derived_dir / "queries.jsonl", selected_queries),
    }
    files = [path for path in raw_dir.rglob("*") if path.is_file()]
    manifest = {
        "pod_id": pod_id,
        "pod_display_name": pod["display_name"],
        "agents": agents,
        "users": users,
        "counts": counts,
        "raw_files": len(files),
        "raw_bytes": sum(path.stat().st_size for path in files),
        "raw_hashes": {str(path.relative_to(raw_dir)): sha256_file(path) for path in files[:5000]},
        "warnings": [] if memory_docs else ["no memory/*.md documents found"],
    }
    write_json(pod_dir / "manifest.json", manifest)
    return manifest


def make_reader(args: argparse.Namespace, pod_id: str) -> StateReader:
    if args.driver == "k8s":
        return K8sReader(
            context=args.context,
            namespace=args.namespace,
            pod_id=pod_id,
            image=args.reader_image,
            reader_user=args.reader_user,
            keep=args.keep_reader,
            timeout=args.reader_timeout,
            node_name=args.node_name,
        )
    if args.driver == "k8s-exec":
        return K8sExecReader(
            context=args.context,
            namespace=args.namespace,
            pod_id=pod_id,
            container=args.container,
            remote_state_dir=args.remote_state_dir,
            timeout=args.reader_timeout,
        )
    if args.driver == "local":
        return LocalReader(state_dir=args.state_dir)
    return DockerReader(pod_id=pod_id, image=args.reader_image, keep=args.keep_reader, user=args.reader_user)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", action="version", version=f"%(prog)s {SCRIPT_VERSION}")
    parser.add_argument("--console-db", required=True, type=Path, help="Path to muad console.db")
    parser.add_argument("--out", required=True, type=Path, help="Output directory (outside the repo)")
    parser.add_argument("--driver", choices=("k8s", "k8s-exec", "docker", "local"), default="k8s")
    parser.add_argument("--context", default=None, help="kubectl context")
    parser.add_argument("--namespace", default="muad")
    parser.add_argument(
        "--state-dir",
        type=Path,
        default=Path("/state"),
        help="State directory for --driver local (already mounted PVC)",
    )
    parser.add_argument(
        "--remote-state-dir",
        default="/home/node/.openclaw",
        help="State directory inside the runtime Pod for --driver k8s-exec",
    )
    parser.add_argument(
        "--container",
        default=None,
        help="Container name inside the runtime Pod for --driver k8s-exec (auto-detected if omitted)",
    )
    parser.add_argument("--pod", action="append", default=[], help="Pod id to export; repeatable")
    parser.add_argument("--all-pods", action="store_true")
    parser.add_argument(
        "--all-runtime-pods",
        action="store_true",
        help="Discover muad-oc-* Pods from kubectl instead of relying only on the Console DB",
    )
    parser.add_argument("--include-main", action="store_true", help="Also export the main agent workspace")
    parser.add_argument("--reader-image", default=DEFAULT_READER_IMAGE)
    parser.add_argument("--reader-user", type=int, default=1000)
    parser.add_argument("--reader-timeout", type=int, default=90)
    parser.add_argument(
        "--node-name",
        default=None,
        help="Pin reader pods to this node; default: auto-detect the running muad-oc-<pod> node",
    )
    parser.add_argument("--keep-reader", action="store_true", help="Keep the temporary reader pod for debugging")
    parser.add_argument("--max-sessions", type=int, default=0, help="Limit session files per pod (testing)")
    parser.add_argument("--max-text-chars", type=int, default=8000)
    parser.add_argument(
        "--include-internal-queries",
        action="store_true",
        help="Include long-task/system-generated user messages (excluded by default)",
    )
    parser.add_argument("--include-names", action="store_true", help="Do not mask display names in console.json")
    parser.add_argument("--include-external-ids", action="store_true", help="Do not mask external IDs in console.json")
    parser.add_argument("--dry-run", action="store_true", help="Print planned scope; do not copy or create pods")
    parser.add_argument(
        "--fail-fast",
        action="store_true",
        help="Abort on the first Pod failure (default: continue and record failures in manifest.json)",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    eprint(f"[export] script_version={SCRIPT_VERSION}")
    if not args.console_db.exists():
        raise SystemExit(f"console DB not found: {args.console_db}")
    if not args.pod and not args.all_pods and not args.all_runtime_pods:
        raise SystemExit("select --pod <id>, --all-pods, or --all-runtime-pods")
    console = load_console(args.console_db)
    if args.all_runtime_pods:
        known_rows = {row["pod_id"]: row for row in console["pods"]}
        runtime_ids = discover_runtime_pods(args, set(known_rows))
        console["pods"] = [known_rows.get(pod_id) or synthetic_pod(pod_id) for pod_id in runtime_ids]
        args.all_pods = True
    pods = select_pods(console, args)
    args.out.mkdir(parents=True, exist_ok=True)
    os.chmod(args.out, 0o700)

    if args.dry_run:
        for pod in pods:
            pod_id = pod["pod_id"]
            users = [row for row in console["human_users"] if row.get("pod_id") == pod_id and row.get("agent_id")]
            agents = sorted({row["agent_id"] for row in users}) or ["<discover>"]
            print(f"pod={pod_id} pvc={pvc_name(pod_id)} users={len(users)} agents={agents}")
            for agent_id in agents:
                if agent_id == "<discover>":
                    continue
                print("  " + "\n  ".join(main_agent_paths() if agent_id == "main" else agent_paths(agent_id)))
        return 0

    export_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    export_root = args.out / export_id
    export_root.mkdir(parents=True, exist_ok=True)
    write_json(export_root / "console.json", redact_console(console, include_names=args.include_names, include_external_ids=args.include_external_ids))

    manifests = []
    failures: list[dict[str, str]] = []
    for pod in pods:
        pod_id = pod["pod_id"]
        eprint(f"[export] pod={pod_id} pvc={pvc_name(pod_id)}")
        reader = make_reader(args, pod_id)
        try:
            with reader:
                manifest = export_pod(pod=pod, console=console, reader=reader, out=export_root, args=args)
                manifests.append(manifest)
                eprint(f"[export] pod={pod_id} counts={manifest['counts']} raw_files={manifest['raw_files']}")
        except Exception as error:  # explicit, visible failure per pod
            eprint(f"[export] pod={pod_id} FAILED: {error}")
            failures.append({"pod_id": pod_id, "error": str(error)})
            if args.fail_fast:
                raise
        finally:
            reader.close()

    summary = {
        "export_id": export_id,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "console_db": str(args.console_db),
        "console_db_sha256": sha256_file(args.console_db),
        "driver": args.driver,
        "namespace": args.namespace if args.driver in {"k8s", "k8s-exec"} else None,
        "state_dir": str(args.state_dir) if args.driver == "local" else None,
        "remote_state_dir": args.remote_state_dir if args.driver == "k8s-exec" else None,
        "pods": manifests,
        "failures": failures,
        "notes": [
            "Raw session/memory files contain user data; keep this directory private.",
            "Trajectory JSONL and session-store/openclaw.json/media are intentionally excluded.",
            "Use memory_documents.created_at < query.timestamp for temporal snapshots.",
        ],
    }
    write_json(export_root / "manifest.json", summary)
    eprint(f"[export] wrote {export_root}")
    if failures:
        eprint(f"[export] completed with {len(failures)} failed pod(s); see manifest.json")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
