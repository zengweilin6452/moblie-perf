"""场景证据与判定：事件落盘、三态判定、报告写出。

判定口径：证据不足一律 ``not_tested``，不把「没跑到」写成通过；
执行期错误与恢复失败一律 ``failed``，不与「未覆盖」混为一谈。
"""

from __future__ import annotations

import json
from collections import defaultdict
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .scenario import ScenarioSpec

__all__ = [
    "EvidenceEvent",
    "EvidenceStore",
    "evaluate_scenario",
    "write_scenario_report",
]

PASSED = "passed"
FAILED = "failed"
NOT_TESTED = "not_tested"

_MISSING = object()


@dataclass
class EvidenceEvent:
    """一条可追溯到具体操作的观测证据。"""

    event_id: str
    source: str
    kind: str
    ts: float
    run_id: str
    scenario_id: str
    operation_id: str
    detail: dict[str, Any] = field(default_factory=dict)
    control_revision: int | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "eventId": self.event_id,
            "source": self.source,
            "kind": self.kind,
            "ts": self.ts,
            "runId": self.run_id,
            "scenarioId": self.scenario_id,
            "operationId": self.operation_id,
            "controlRevision": self.control_revision,
            "detail": self.detail,
        }


class EvidenceStore:
    """JSONL 事件存储：追加即落盘，``events`` 供判定读取。"""

    def __init__(self, path: str | Path):
        self.path = Path(path)
        self._events: list[EvidenceEvent] = []

    def append(self, event: EvidenceEvent) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(event.to_dict(), ensure_ascii=False) + "\n")
        self._events.append(event)

    @property
    def events(self) -> list[EvidenceEvent]:
        return list(self._events)


def _verdict_for_operation(operation, candidates: Sequence[EvidenceEvent]) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "operationId": operation.operation_id,
        "requiredSources": list(operation.required_sources),
        "evidenceCount": len(candidates),
        "mismatches": [],
    }
    if not candidates:
        entry["verdict"] = NOT_TESTED
        entry["reason"] = "缺少所需来源的证据"
        return entry

    detail = candidates[-1].detail or {}
    for key, expected in operation.expected_observation.items():
        actual = detail.get(key, _MISSING)
        if actual is _MISSING or actual != expected:
            entry["mismatches"].append(
                {
                    "key": key,
                    "expected": expected,
                    "actual": None if actual is _MISSING else actual,
                    "missing": actual is _MISSING,
                }
            )
    entry["verdict"] = PASSED if not entry["mismatches"] else FAILED
    if entry["mismatches"]:
        entry["reason"] = "观测与期望不一致"
    return entry


def evaluate_scenario(
    spec: ScenarioSpec,
    events: Iterable[EvidenceEvent],
    *,
    restore_errors: Sequence[str] = (),
    collection_errors: Sequence[str] = (),
) -> dict[str, Any]:
    """按操作逐条比对期望与观测，产出三态结论。

    restore_errors / collection_errors 非空即整体失败：恢复没做干净或执行期出错，
    都不能算通过。
    """
    by_operation: dict[str, list[EvidenceEvent]] = defaultdict(list)
    for event in events:
        by_operation[event.operation_id].append(event)

    operations = []
    for operation in spec.operations:
        candidates = [
            event
            for event in by_operation.get(operation.operation_id, [])
            if not operation.required_sources or event.source in operation.required_sources
        ]
        operations.append(_verdict_for_operation(operation, candidates))

    verdicts = {item["verdict"] for item in operations}
    if FAILED in verdicts or restore_errors or collection_errors:
        verdict = FAILED
    elif verdicts == {PASSED}:
        verdict = PASSED
    else:
        verdict = NOT_TESTED

    return {
        "runId": spec.run_id,
        "scenarioId": spec.scenario_id,
        "verdict": verdict,
        "operations": operations,
        "restoreErrors": list(restore_errors),
        "collectionErrors": list(collection_errors),
    }


def write_scenario_report(path: str | Path, report: dict[str, Any]) -> None:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
