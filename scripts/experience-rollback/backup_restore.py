#!/usr/bin/env python3
"""Backup and restore verification for the experience system (w09).

The rollback contract is hash based:

* ``create_backup`` copies a tree into ``<backup>/files/`` and writes
  ``<backup>/manifest.json`` with the SHA-256 of every source file.
* ``restore`` copies every manifest entry back and re-hashes the destination.
  A restore is ``ok`` only when the restored hash equals the manifest hash and
  the backup copy itself still hashes to the value recorded at backup time.
* ``verify`` compares the live tree to a manifest without writing anything.

All paths are confined to the given root. A manifest entry that escapes the
root is rejected, never followed.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any, Iterable

MANIFEST_NAME = "manifest.json"
FILES_DIR = "files"
VERSION = 1


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _safe_rel(rel: str) -> PurePosixPath:
    """Reject absolute paths and any ``..`` segment."""
    pure = PurePosixPath(str(rel).replace("\\", "/"))
    if pure.is_absolute():
        raise ValueError(f"absolute path is not allowed: {rel!r}")
    if any(part == ".." for part in pure.parts):
        raise ValueError(f"path traversal is not allowed: {rel!r}")
    if not pure.parts or pure.parts in ((".",),):
        raise ValueError(f"empty path is not allowed: {rel!r}")
    return pure


def _iter_targets(root: Path, globs: Iterable[str] | None = None) -> list[Path]:
    if globs:
        found: set[Path] = set()
        for pattern in globs:
            found.update(p for p in root.glob(pattern) if p.is_file())
        return sorted(found)
    return sorted(p for p in root.rglob("*") if p.is_file())


def create_backup(
    root: str | Path,
    backup_dir: str | Path,
    globs: Iterable[str] | None = None,
) -> dict[str, Any]:
    root_path = Path(root).resolve()
    if not root_path.is_dir():
        raise ValueError(f"root is not a directory: {root_path}")
    backup_path = Path(backup_dir).resolve()
    files_dir = backup_path / FILES_DIR
    files_dir.mkdir(parents=True, exist_ok=True)

    entries: list[dict[str, Any]] = []
    for source in _iter_targets(root_path, globs):
        rel = source.relative_to(root_path).as_posix()
        _safe_rel(rel)
        destination = files_dir / rel
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, destination)
        source_hash = sha256_file(source)
        backup_hash = sha256_file(destination)
        entries.append(
            {
                "path": rel,
                "sha256": source_hash,
                "backup_sha256": backup_hash,
                "size": source.stat().st_size,
            }
        )

    manifest: dict[str, Any] = {
        "version": VERSION,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "root": str(root_path),
        "file_count": len(entries),
        "files": entries,
    }
    (backup_path / MANIFEST_NAME).write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    return manifest


def load_manifest(backup_dir: str | Path) -> dict[str, Any]:
    manifest_path = Path(backup_dir) / MANIFEST_NAME
    data = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("files"), list):
        raise ValueError(f"invalid manifest: {manifest_path}")
    return data


def restore(backup_dir: str | Path, root: str | Path) -> dict[str, Any]:
    backup_path = Path(backup_dir).resolve()
    root_path = Path(root).resolve()
    manifest = load_manifest(backup_path)
    files_dir = backup_path / FILES_DIR

    results: list[dict[str, Any]] = []
    for entry in manifest["files"]:
        rel = str(entry.get("path", ""))
        try:
            pure = _safe_rel(rel)
        except ValueError as error:
            results.append({"path": rel, "ok": False, "reason": str(error)})
            continue

        source = files_dir / pure
        destination = root_path / pure
        expected = entry.get("sha256")
        backup_expected = entry.get("backup_sha256")
        if not source.is_file():
            results.append({"path": rel, "ok": False, "reason": "backup copy missing"})
            continue

        actual_backup = sha256_file(source)
        if backup_expected and actual_backup != backup_expected:
            results.append(
                {
                    "path": rel,
                    "ok": False,
                    "reason": "backup copy hash mismatch",
                    "expected_sha256": backup_expected,
                    "actual_sha256": actual_backup,
                }
            )
            continue

        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, destination)
        actual = sha256_file(destination)
        ok = expected == actual
        results.append(
            {
                "path": rel,
                "ok": ok,
                "expected_sha256": expected,
                "actual_sha256": actual,
                **({} if ok else {"reason": "restored hash mismatch"}),
            }
        )

    return {
        "ok": all(item["ok"] for item in results),
        "file_count": len(results),
        "files": results,
    }


def verify(manifest_path: str | Path, root: str | Path) -> dict[str, Any]:
    manifest_path = Path(manifest_path)
    root_path = Path(root).resolve()
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    results: list[dict[str, Any]] = []
    for entry in manifest.get("files", []):
        rel = str(entry.get("path", ""))
        try:
            pure = _safe_rel(rel)
        except ValueError as error:
            results.append({"path": rel, "ok": False, "reason": str(error)})
            continue
        target = root_path / pure
        expected = entry.get("sha256")
        if not target.is_file():
            results.append({"path": rel, "ok": False, "reason": "missing"})
            continue
        actual = sha256_file(target)
        results.append(
            {
                "path": rel,
                "ok": actual == expected,
                "expected_sha256": expected,
                "actual_sha256": actual,
            }
        )
    return {
        "ok": all(item["ok"] for item in results),
        "file_count": len(results),
        "files": results,
    }


def _print(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, indent=2, ensure_ascii=False))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    backup_parser = sub.add_parser("backup", help="copy a tree and write a manifest")
    backup_parser.add_argument("--root", required=True)
    backup_parser.add_argument("--backup-dir", required=True)
    backup_parser.add_argument("--glob", action="append", default=None)

    restore_parser = sub.add_parser("restore", help="restore a manifest into a root")
    restore_parser.add_argument("--backup-dir", required=True)
    restore_parser.add_argument("--root", required=True)

    verify_parser = sub.add_parser("verify", help="compare a live tree to a manifest")
    verify_parser.add_argument("--manifest", required=True)
    verify_parser.add_argument("--root", required=True)

    args = parser.parse_args(argv)
    if args.command == "backup":
        _print(create_backup(args.root, args.backup_dir, args.glob))
        return 0
    if args.command == "restore":
        result = restore(args.backup_dir, args.root)
        _print(result)
        return 0 if result["ok"] else 1
    if args.command == "verify":
        result = verify(args.manifest, args.root)
        _print(result)
        return 0 if result["ok"] else 1
    return 2


if __name__ == "__main__":
    sys.exit(main())
