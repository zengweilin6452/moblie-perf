"""场景执行：把控制面、UI 驱动和证据存储串成一次可判定的运行。

驱动只负责「按操作产出观测」，本模块负责发布控制、收集证据、执行恢复并出报告。
驱动报错不会静默成未覆盖，而是进 collection_errors 让整体判失败。
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .scenario import ScenarioControl, ScenarioSpec
from .scenario_evidence import (
    EvidenceEvent,
    EvidenceStore,
    evaluate_scenario,
    write_scenario_report,
)

__all__ = ["CallbackUiDriver", "DriverObservation", "ScenarioControlPlane", "ScenarioRunner"]


@dataclass
class DriverObservation:
    """驱动执行一个操作的结果：证据事件，或一条脱敏错误。"""

    events: tuple[EvidenceEvent, ...] = ()
    error: str | None = None


class ScenarioControlPlane:
    """控制面基类：发布规则快照、运行结束后恢复。

    子类维护自己的 ``revision`` 与 ``identity``；每次 publish/restore 都应推进
    revision，让证据能追溯到当时的规则版本。
    """

    revision: int = 0
    identity: tuple[str, str] | None = None

    def publish(
        self, run_id: str, scenario_id: str, rules: Sequence[Any] = ()
    ) -> ScenarioControl:
        raise NotImplementedError

    def restore(self) -> ScenarioControl:
        raise NotImplementedError


class CallbackUiDriver:
    """把宿主的 ``execute(operation, *, control_revision)`` 适配成驱动。"""

    def __init__(self, callback: Callable[..., Any]):
        self._callback = callback

    def execute(self, operation: Any, *, control_revision: int) -> DriverObservation:
        return self._callback(operation, control_revision=control_revision)


class ScenarioRunner:
    def __init__(
        self,
        control: ScenarioControlPlane,
        driver: Any,
        *,
        store: EvidenceStore | None = None,
        report_path: str | Path | None = None,
    ):
        self._control = control
        self._driver = driver
        self._store = store
        self._report_path = Path(report_path) if report_path is not None else None

    def run(self, spec: ScenarioSpec) -> dict[str, Any]:
        collection_errors: list[str] = []
        control = self._control.publish(spec.run_id, spec.scenario_id, spec.rules)

        for operation in spec.operations:
            observation = self._driver.execute(operation, control_revision=control.revision)
            if self._store is not None:
                for event in getattr(observation, "events", ()) or ():
                    self._store.append(event)
            error = getattr(observation, "error", None)
            if error:
                collection_errors.append(f"{operation.operation_id}: {error}")

        try:
            self._control.restore()
        except Exception as exc:  # noqa: BLE001 - 恢复失败必须暴露，不能吞掉
            collection_errors.append(f"restore: {type(exc).__name__}: {exc}")

        events = self._store.events if self._store is not None else ()
        report = evaluate_scenario(spec, events, collection_errors=collection_errors)
        if self._report_path is not None:
            write_scenario_report(self._report_path, report)
        return report
