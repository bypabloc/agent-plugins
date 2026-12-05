"""vigilancia.synapse_summary: un bloqueo al principio de una traza grande también se informa.

Traza real (WSL, 2026-12-05): la traza diaria de Synapse pesa 51 a 83 MB y el colector leía solo los últimos 4 MB; 11
bloqueos de detect_secrets de tres días no aparecieron en el reporte.
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import vigilancia  # noqa: E402


def test_un_bloqueo_temprano_en_una_traza_grande_se_informa(tmp_path, monkeypatch):
    now = datetime.now()
    ts = now.isoformat(timespec="milliseconds")
    lines = [
        {"ts": ts, "run": "r1", "session": "s1", "hook": "detect_secrets", "tool": "Write", "step": "input", "cwd": "/w/p"},
        {"ts": ts, "run": "r1", "session": "s1", "hook": "detect_secrets", "step": "decision", "decision": "block",
         "rule": "signature", "target": "<10 caracteres>"},
    ]
    filler = json.dumps({"ts": ts, "run": "rx", "hook": "block_env_read", "step": "decision", "decision": "pass",
                         "rule": "env.no_reference", "target": "x" * 300})
    log = tmp_path / f"{now:%Y-%m-%d}.jsonl"
    with log.open("w", encoding="utf-8") as handle:
        for row in lines:
            handle.write(json.dumps(row) + "\n")
        for _ in range(6 * 1024 * 1024 // len(filler) + 1):
            handle.write(filler + "\n")
    monkeypatch.setattr(vigilancia, "synapse_log_dirs", lambda: [tmp_path])
    summary = vigilancia.synapse_summary(datetime.now(timezone.utc) - timedelta(hours=1))
    assert summary["by_rule"] == {"claude block signature": 1}
    assert summary["decisions"][0]["cwd"] == "/w/p"
