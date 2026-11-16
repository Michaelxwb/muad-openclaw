#!/usr/bin/env python3
"""Normalize a muad-openclaw export directory into a reviewable dataset.

Input is the directory produced by export_memory.py:

  <export_dir>/
    console.json
    manifest.json
    pods/<pod_id>/
      pod.json
      users.json
      identities.json
      manifest.json
      derived/
        memory_documents.jsonl
        sessions_index.jsonl
        messages.jsonl
        queries.jsonl

The normalizer is offline: no database, cluster, model, or network access.
It produces a document/chunk corpus, deduplicated queries, a deterministic
candidate view for human labeling, and an audit report.

Python 3.7+ (3.9+ recommended), standard library only.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import re
import statistics
import sys
import unicodedata
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

SCRIPT_VERSION = "2026-11-13.1"
CJK = r"\u3400-\u4dbf\u4e00-\u9fff"
TERM_RE = re.compile(rf"[a-z0-9]+|[{CJK}]+")
HEADING_RE = re.compile(r"^(#{1,4})\s+(.+?)\s*$")
DATE_FILE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}(?:-\d+)?\.md$")
PROCEDURE_HINTS = (
    "步骤",
    "流程",
    "如何",
    "操作",
    "命令",
    "配置",
    "口径",
    "部署",
    "接入",
    "使用",
    "runbook",
    "操作准则",
    "请求",
    "接口",
    "脚本",
    "skill",
)
HISTORY_HINTS = ("会话", "历史", "上次", "结果", "执行", "运行", "记录", "完成", "失败", "登录")
FACT_HINTS = ("用户", "姓名", "偏好", "账号", "环境", "地址", "事实", "背景", "约定", "密码", "token")
STATE_HINTS = ("当前状态", "进度", "正在", "排队", "任务", "实时", "状态")
COMMAND_PREFIXES = ("curl ", "python ", "python3 ", "kubectl ", "docker ", "bash ", "sh ", "node ")
FOLLOWUP_PREFIXES = ("再", "继续", "发我", "这个", "那个", "它", "上述", "上面", "然后", "现在", "好", "可以", "不对", "不是", "再来", "重试")


def eprint(*args: object) -> None:
    print(*args, file=sys.stderr)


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


def read_jsonl(path: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    if not path.exists():
        return rows
    with path.open(encoding="utf-8", errors="replace") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return rows


def sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def normalize_text(value: str) -> str:
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", value or "")).strip()


def tokenize(value: str) -> set[str]:
    text = unicodedata.normalize("NFKC", value or "").casefold()
    tokens: set[str] = set()
    for match in TERM_RE.finditer(text):
        term = match.group()
        if term[0].isascii():
            tokens.add(term)
        else:
            tokens.update(term[index : index + 2] for index in range(len(term) - 1))
    return tokens


def overlap_score(query: str, document: str) -> float:
    wanted = tokenize(query)
    if not wanted:
        return 0.0
    found = wanted & tokenize(document)
    return len(found) / len(wanted)


def user_label(user: dict[str, Any] | None, human_user_id: str | None, agent_id: str | None) -> str:
    if user:
        label = user.get("display_name")
        if label and label != "***":
            return label
    if human_user_id:
        return "user-" + human_user_id[:8]
    if agent_id:
        return agent_id
    return "unknown"


def classify_query(text: str, context: list[dict[str, Any]]) -> str:
    value = normalize_text(text)
    if not value:
        return "empty"
    lowered = value.lower()
    if value.startswith("/") or lowered.startswith(COMMAND_PREFIXES):
        return "command"
    if "continue the openclaw runtime event" in lowered:
        return "test"
    if len(value) <= 8 or value.startswith(FOLLOWUP_PREFIXES):
        return "followup_candidate"
    if "skill" in lowered:
        return "skill_candidate"
    if context and len(value) <= 16:
        return "short_context_candidate"
    return "standalone"


def doc_kind(doc: dict[str, Any]) -> str:
    if doc.get("session_id"):
        return "session_summary"
    name = str(doc.get("file_name") or "")
    if DATE_FILE_RE.match(name):
        return "daily_note"
    return "unknown"


def layer_hints(text: str, kind: str) -> list[str]:
    lowered = text.casefold()
    hints: list[str] = []
    if kind == "session_summary":
        hints.append("memory_history")
    if any(word.casefold() in lowered for word in PROCEDURE_HINTS):
        hints.append("memory_procedure")
    if any(word.casefold() in lowered for word in HISTORY_HINTS) and "memory_history" not in hints:
        hints.append("memory_history")
    if any(word.casefold() in lowered for word in FACT_HINTS):
        hints.append("memory_fact")
    if any(word.casefold() in lowered for word in STATE_HINTS):
        hints.append("runtime_state_candidate")
    return hints or ["unknown"]


def doc_title(content: str, fallback: str) -> str:
    for line in content.splitlines():
        stripped = line.strip()
        if stripped.startswith("#"):
            title = stripped.lstrip("#").strip()
            if title:
                return title[:160]
    return fallback


def split_sections(content: str) -> list[tuple[str, str]]:
    """Split markdown into (heading_path, body) sections."""
    lines = content.splitlines()
    sections: list[tuple[str, str]] = []
    heading_stack: list[tuple[int, str]] = []
    current: list[str] = []
    current_path = "(preamble)"
    for line in lines:
        match = HEADING_RE.match(line)
        if match:
            if current:
                sections.append((current_path, "\n".join(current).strip()))
            level = len(match.group(1))
            title = match.group(2).strip()
            heading_stack = [(lvl, text) for lvl, text in heading_stack if lvl < level]
            heading_stack.append((level, title))
            current_path = " > ".join(text for _, text in heading_stack)
            current = [line]
        else:
            current.append(line)
    if current:
        sections.append((current_path, "\n".join(current).strip()))
    return [(path, body) for path, body in sections if body.strip()]


def chunk_section(text: str, max_chars: int) -> list[str]:
    if len(text) <= max_chars:
        return [text]
    chunks: list[str] = []
    paragraphs = re.split(r"\n{2,}", text)
    current: list[str] = []
    current_len = 0
    for paragraph in paragraphs:
        if current and current_len + len(paragraph) + 2 > max_chars:
            chunks.append("\n\n".join(current).strip())
            current, current_len = [], 0
        if len(paragraph) > max_chars:
            for start in range(0, len(paragraph), max_chars):
                piece = paragraph[start : start + max_chars].strip()
                if piece:
                    chunks.append(piece)
            continue
        current.append(paragraph)
        current_len += len(paragraph) + 2
    if current:
        chunks.append("\n\n".join(current).strip())
    return [chunk for chunk in chunks if chunk]


def build_chunks(doc: dict[str, Any], max_chars: int) -> list[dict[str, Any]]:
    content = doc.get("content") or ""
    sections = split_sections(content)
    if not sections:
        sections = [(doc_title(content, "document"), content)]
    chunks: list[dict[str, Any]] = []
    for section_index, (section_path, body) in enumerate(sections):
        for part_index, text in enumerate(chunk_section(body, max_chars)):
            chunk_id = "chk_" + sha256_text(f"{doc['doc_id']}/{section_index}/{part_index}/{text[:80]}")[:16]
            chunks.append(
                {
                    "chunk_id": chunk_id,
                    "doc_id": doc["doc_id"],
                    "pod_id": doc.get("pod_id"),
                    "human_user_id": doc.get("human_user_id"),
                    "agent_id": doc.get("agent_id"),
                    "user_label": doc.get("user_label"),
                    "doc_kind": doc.get("doc_kind"),
                    "layer_hints": doc.get("layer_hints") or [],
                    "created_at": doc.get("created_at"),
                    "session_id": doc.get("session_id"),
                    "source": doc.get("source"),
                    "section_index": section_index,
                    "part_index": part_index,
                    "section_path": section_path,
                    "text": text,
                    "char_count": len(text),
                }
            )
    return chunks


def parse_export(export_dir: Path, pod_filter: str | None) -> tuple[dict[str, Any], list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    console_path = export_dir / "console.json"
    if not console_path.exists():
        raise SystemExit(f"console.json not found in {export_dir}")
    console = json.loads(console_path.read_text(encoding="utf-8"))
    users = {row.get("human_user_id"): row for row in console.get("human_users", [])}
    identities_by_user: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in console.get("user_identities", []):
        identities_by_user[row.get("human_user_id")].append(row)

    pods: list[dict[str, Any]] = []
    memory_docs: list[dict[str, Any]] = []
    queries: list[dict[str, Any]] = []
    sessions: list[dict[str, Any]] = []

    pod_dirs = sorted(path for path in (export_dir / "pods").glob("*") if path.is_dir())
    for pod_dir in pod_dirs:
        pod_id = pod_dir.name
        if pod_filter and pod_id != pod_filter:
            continue
        pod_path = pod_dir / "pod.json"
        pod = json.loads(pod_path.read_text(encoding="utf-8")) if pod_path.exists() else {"pod_id": pod_id}
        pods.append(pod)
        derived = pod_dir / "derived"
        for doc in read_jsonl(derived / "memory_documents.jsonl"):
            user = users.get(doc.get("human_user_id"))
            identity = (identities_by_user.get(doc.get("human_user_id")) or [{}])[0]
            doc["user_label"] = user_label(user, doc.get("human_user_id"), doc.get("agent_id"))
            doc["channel"] = doc.get("channel") or identity.get("channel")
            doc["peer"] = doc.get("peer") or identity.get("external_id")
            doc["doc_kind"] = doc_kind(doc)
            doc["layer_hints"] = layer_hints(doc.get("content") or "", doc["doc_kind"])
            memory_docs.append(doc)
        for query in read_jsonl(derived / "queries.jsonl"):
            user = users.get(query.get("human_user_id"))
            identity = (identities_by_user.get(query.get("human_user_id")) or [{}])[0]
            query["user_label"] = user_label(user, query.get("human_user_id"), query.get("agent_id"))
            query["channel"] = query.get("channel") or identity.get("channel")
            query["peer"] = query.get("peer") or identity.get("external_id")
            query["query_type_hint"] = classify_query(query.get("text") or "", query.get("context") or [])
            query["text_normalized"] = normalize_text(query.get("text") or "")
            queries.append(query)
        for session in read_jsonl(derived / "sessions_index.jsonl"):
            user = users.get(session.get("human_user_id"))
            session["user_label"] = user_label(user, session.get("human_user_id"), session.get("agent_id"))
            sessions.append(session)
    return console, pods, memory_docs, queries, sessions


def deduplicate_queries(queries: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    unique: list[dict[str, Any]] = []
    duplicates: list[dict[str, Any]] = []
    seen: dict[tuple[Any, ...], dict[str, Any]] = {}
    for query in queries:
        key = (
            query.get("pod_id"),
            query.get("human_user_id") or query.get("agent_id"),
            query.get("session_id"),
            query.get("text_normalized"),
        )
        if key in seen:
            first = seen[key]
            first["duplicate_count"] = first.get("duplicate_count", 1) + 1
            duplicates.append(
                {
                    "query_id": query.get("query_id"),
                    "duplicate_of": first.get("query_id"),
                    "pod_id": query.get("pod_id"),
                    "human_user_id": query.get("human_user_id"),
                    "session_id": query.get("session_id"),
                    "text": query.get("text"),
                }
            )
            continue
        query["duplicate_count"] = 1
        seen[key] = query
        unique.append(query)
    return unique, duplicates


def build_candidates(
    queries: list[dict[str, Any]],
    docs: list[dict[str, Any]],
    chunks_by_doc: dict[str, list[dict[str, Any]]],
    max_candidates: int,
) -> list[dict[str, Any]]:
    docs_by_id = {doc["doc_id"]: doc for doc in docs}
    output: list[dict[str, Any]] = []
    for query in queries:
        available = [doc_id for doc_id in (query.get("available_memory_ids") or []) if doc_id in docs_by_id]
        scored = []
        query_text = query.get("text") or ""
        for doc_id in available:
            doc = docs_by_id[doc_id]
            score = overlap_score(query_text, (doc.get("summary") or "") + "\n" + (doc.get("content") or ""))
            scored.append((score, doc))
        scored.sort(key=lambda item: (-item[0], item[1].get("doc_id") or ""))
        selected = scored[:max_candidates]
        candidates = []
        for score, doc in selected:
            chunks = chunks_by_doc.get(doc["doc_id"], [])
            chunk_scored = sorted(
                ((overlap_score(query_text, chunk.get("text") or ""), chunk) for chunk in chunks),
                key=lambda item: (-item[0], item[1].get("chunk_id") or ""),
            )
            candidates.append(
                {
                    "doc_id": doc["doc_id"],
                    "score": round(score, 6),
                    "title": doc_title(doc.get("content") or "", doc.get("file_name") or doc["doc_id"]),
                    "doc_kind": doc.get("doc_kind"),
                    "layer_hints": doc.get("layer_hints"),
                    "char_count": len(doc.get("content") or ""),
                    "chunk_ids": [chunk["chunk_id"] for _, chunk in chunk_scored[:3]],
                    "chunk_sections": [chunk.get("section_path") for _, chunk in chunk_scored[:3]],
                }
            )
        output.append(
            {
                "query_id": query.get("query_id"),
                "pod_id": query.get("pod_id"),
                "human_user_id": query.get("human_user_id"),
                "agent_id": query.get("agent_id"),
                "session_id": query.get("session_id"),
                "query_type_hint": query.get("query_type_hint"),
                "text": query.get("text"),
                "available_memory_count": len(available),
                "candidates": candidates,
            }
        )
    return output


def build_audit(
    export_dir: Path,
    pods: list[dict[str, Any]],
    docs: list[dict[str, Any]],
    chunks: list[dict[str, Any]],
    queries: list[dict[str, Any]],
    duplicates: list[dict[str, Any]],
    candidates: list[dict[str, Any]],
) -> dict[str, Any]:
    per_pod: dict[str, Any] = {}
    for pod in pods:
        pod_id = pod.get("pod_id")
        pod_queries = [q for q in queries if q.get("pod_id") == pod_id]
        pod_docs = [d for d in docs if d.get("pod_id") == pod_id]
        pod_chunks = [c for c in chunks if c.get("pod_id") == pod_id]
        per_pod[pod_id] = {
            "queries": len(pod_queries),
            "memory_docs": len(pod_docs),
            "chunks": len(pod_chunks),
            "users": len({q.get("human_user_id") or q.get("agent_id") for q in pod_queries}),
            "zero_candidate_queries": sum(1 for q in pod_queries if not q.get("available_memory_count")),
            "query_types": dict(Counter(q.get("query_type_hint") for q in pod_queries)),
            "doc_kinds": dict(Counter(d.get("doc_kind") for d in pod_docs)),
        }
    return {
        "export_dir": str(export_dir),
        "pods": per_pod,
        "totals": {
            "queries": len(queries),
            "duplicate_queries": len(duplicates),
            "memory_docs": len(docs),
            "chunks": len(chunks),
            "candidate_rows": len(candidates),
            "zero_candidate_queries": sum(1 for q in queries if not q.get("available_memory_count")),
            "queries_with_positive_candidate_score": sum(
                1 for row in candidates if any(item.get("score", 0) > 0 for item in row.get("candidates") or [])
            ),
            "queries_with_all_zero_candidate_score": sum(
                1
                for row in candidates
                if row.get("candidates") and all(item.get("score", 0) == 0 for item in row["candidates"])
            ),
            "short_queries": sum(1 for q in queries if len(normalize_text(q.get("text") or "")) <= 10),
            "query_types": dict(Counter(q.get("query_type_hint") for q in queries)),
            "doc_kinds": dict(Counter(d.get("doc_kind") for d in docs)),
            "layer_hints": dict(Counter(hint for d in docs for hint in (d.get("layer_hints") or []))),
        },
        "quality": {
            "docs_without_session_id": sum(1 for d in docs if not d.get("session_id")),
            "docs_without_user": sum(1 for d in docs if not d.get("human_user_id")),
            "queries_without_user": sum(1 for q in queries if not q.get("human_user_id")),
            "queries_without_peer": sum(1 for q in queries if not q.get("peer")),
            "docs_over_2048_chars": sum(1 for d in docs if len(d.get("content") or "") > 2048),
            "chunks_over_1024_chars": sum(1 for c in chunks if c.get("char_count", 0) > 1024),
            "chunks_over_2048_chars": sum(1 for c in chunks if c.get("char_count", 0) > 2048),
            "max_doc_chars": max((len(d.get("content") or "") for d in docs), default=0),
            "max_chunk_chars": max((c.get("char_count", 0) for c in chunks), default=0),
        },
        "empty_pods": [
            pod_id
            for pod_id, row in per_pod.items()
            if row.get("queries") == 0 and row.get("memory_docs") == 0
        ],
        "warnings": [
            "query_type_hint and layer_hints are heuristic; review before labeling",
            "same-session memory summaries are future information for queries in that session",
            "no labels are generated; required/acceptable/negative must be annotated",
        ],
    }


def write_label_sheet(path: Path, queries: list[dict[str, Any]], candidates_by_query: dict[str, dict[str, Any]]) -> None:
    columns = [
        "query_id",
        "pod_id",
        "human_user_id",
        "user_label",
        "query_type_hint",
        "query",
        "context",
        "available_memory_count",
        "candidate_docs",
        "required_doc_ids",
        "acceptable_doc_ids",
        "negative_doc_ids",
        "notes",
    ]
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=columns)
        writer.writeheader()
        for query in queries:
            candidate = candidates_by_query.get(query.get("query_id")) or {}
            docs = candidate.get("candidates") or []
            candidate_text = "; ".join(
                f"{item['doc_id']}|{item['score']:.3f}|{item['title'][:80]}" for item in docs
            )
            context = "\n---\n".join(
                f"{item.get('role')}: {(item.get('text') or '')[:500]}" for item in (query.get("context") or [])
            )
            writer.writerow(
                {
                    "query_id": query.get("query_id"),
                    "pod_id": query.get("pod_id"),
                    "human_user_id": query.get("human_user_id"),
                    "user_label": query.get("user_label"),
                    "query_type_hint": query.get("query_type_hint"),
                    "query": query.get("text"),
                    "context": context,
                    "available_memory_count": query.get("available_memory_count"),
                    "candidate_docs": candidate_text,
                    "required_doc_ids": "",
                    "acceptable_doc_ids": "",
                    "negative_doc_ids": "",
                    "notes": "",
                }
            )
    os.chmod(path, 0o600)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", action="version", version=f"%(prog)s {SCRIPT_VERSION}")
    parser.add_argument("--export-dir", required=True, type=Path, help="Directory produced by export_memory.py")
    parser.add_argument("--out", required=True, type=Path, help="Output dataset directory")
    parser.add_argument("--pod", default=None, help="Only normalize one pod_id")
    parser.add_argument("--chunk-chars", type=int, default=1200)
    parser.add_argument("--max-candidates", type=int, default=8)
    parser.add_argument("--limit-queries", type=int, default=0, help="Limit queries for a smoke test")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    eprint(f"[normalize] script_version={SCRIPT_VERSION}")
    if not args.export_dir.is_dir():
        raise SystemExit(f"export dir not found: {args.export_dir}")
    if args.chunk_chars < 200:
        raise SystemExit("--chunk-chars must be >= 200")
    console, pods, docs, queries, sessions = parse_export(args.export_dir, args.pod)
    if not pods:
        raise SystemExit(f"no pod directories found in {args.export_dir}/pods")
    queries, duplicates = deduplicate_queries(queries)
    if args.limit_queries:
        queries = queries[: args.limit_queries]

    chunks_by_doc: dict[str, list[dict[str, Any]]] = {}
    chunks: list[dict[str, Any]] = []
    for doc in docs:
        doc_chunks = build_chunks(doc, args.chunk_chars)
        chunks_by_doc[doc["doc_id"]] = doc_chunks
        chunks.extend(doc_chunks)

    candidates = build_candidates(queries, docs, chunks_by_doc, args.max_candidates)
    candidates_by_query = {row["query_id"]: row for row in candidates}

    args.out.mkdir(parents=True, exist_ok=True)
    os.chmod(args.out, 0o700)
    counts = {
        "queries": write_jsonl(args.out / "queries.jsonl", queries),
        "memory_docs": write_jsonl(args.out / "memory_docs.jsonl", docs),
        "memory_chunks": write_jsonl(args.out / "memory_chunks.jsonl", chunks),
        "candidates": write_jsonl(args.out / "candidates.jsonl", candidates),
        "duplicates": write_jsonl(args.out / "duplicates.jsonl", duplicates),
        "sessions": write_jsonl(args.out / "sessions_index.jsonl", sessions),
    }
    write_label_sheet(args.out / "label_sheet.csv", queries, candidates_by_query)
    audit = build_audit(args.export_dir, pods, docs, chunks, queries, duplicates, candidates)
    write_json(args.out / "audit.json", audit)
    manifest = {
        "normalizer_version": SCRIPT_VERSION,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "export_dir": str(args.export_dir),
        "console_sha256": sha256_file(args.export_dir / "console.json"),
        "counts": counts,
        "params": {
            "pod": args.pod,
            "chunk_chars": args.chunk_chars,
            "max_candidates": args.max_candidates,
            "limit_queries": args.limit_queries,
        },
    }
    write_json(args.out / "manifest.json", manifest)
    eprint(f"[normalize] wrote {args.out}")
    eprint(f"[normalize] counts={counts}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
