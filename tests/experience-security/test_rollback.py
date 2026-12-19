"""Tests for the experience rollback (backup/restore) tooling (w09).

The rollback test restores hashes: after a backup, a mutation, and a delete,
``restore`` must bring every file back to the SHA-256 recorded in the manifest.
A tampered backup and a path-traversal manifest must fail closed.
"""

from __future__ import annotations

import hashlib
import json

import pytest

import backup_restore


def sha256(path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def snapshot(root) -> dict[str, str]:
    return {
        path.relative_to(root).as_posix(): sha256(path)
        for path in root.rglob("*")
        if path.is_file()
    }


def test_backup_then_restore_restores_hashes(tmp_path) -> None:
    root = tmp_path / "target"
    root.mkdir()
    (root / "a.txt").write_text("alpha\n", encoding="utf-8")
    (root / "sub").mkdir()
    (root / "sub" / "b.txt").write_text("beta\n", encoding="utf-8")
    before = snapshot(root)

    manifest = backup_restore.create_backup(root, tmp_path / "backup")
    assert manifest["file_count"] == 2
    assert {entry["path"] for entry in manifest["files"]} == set(before)

    # Mutate one file and delete another, then restore.
    (root / "a.txt").write_text("MUTATED\n", encoding="utf-8")
    (root / "sub" / "b.txt").unlink()

    result = backup_restore.restore(tmp_path / "backup", root)
    assert result["ok"] is True, result
    assert snapshot(root) == before

    verify = backup_restore.verify(tmp_path / "backup" / "manifest.json", root)
    assert verify["ok"] is True, verify


def test_tampered_backup_fails_closed(tmp_path) -> None:
    root = tmp_path / "target"
    root.mkdir()
    (root / "a.txt").write_text("alpha\n", encoding="utf-8")
    backup_restore.create_backup(root, tmp_path / "backup")

    tampered = tmp_path / "backup" / "files" / "a.txt"
    tampered.write_text("TAMPERED\n", encoding="utf-8")

    result = backup_restore.restore(tmp_path / "backup", root)
    assert result["ok"] is False
    assert "backup copy hash mismatch" in result["files"][0]["reason"]


def test_manifest_path_traversal_is_rejected(tmp_path) -> None:
    root = tmp_path / "target"
    root.mkdir()
    (root / "a.txt").write_text("alpha\n", encoding="utf-8")
    backup_restore.create_backup(root, tmp_path / "backup")

    manifest_path = tmp_path / "backup" / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["files"][0]["path"] = "../evil.txt"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    result = backup_restore.restore(tmp_path / "backup", root)
    assert result["ok"] is False
    assert "traversal" in result["files"][0]["reason"]
    assert not (tmp_path / "evil.txt").exists()

    with pytest.raises(ValueError):
        backup_restore._safe_rel("../evil.txt")
