"""场景规格与控制快照：只描述「做什么 / 期望什么」，不碰设备、不产生证据。

与 kit 的关系：本模块是纯数据层，宿主用它把一段 UI 编排声明成可判定的场景；
采集与设备准入仍由 :mod:`mobile_perf.kit` 负责。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

__all__ = ["OperationSpec", "ScenarioControl", "ScenarioSpec"]


@dataclass(frozen=True)
class OperationSpec:
    """单个操作：驱动载荷 + 期望观测 + 判定所需证据来源。"""

    operation_id: str
    expected_observation: dict[str, Any]
    required_sources: tuple[str, ...] = ()
    driver_payload: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class ScenarioSpec:
    """一次场景：按顺序执行的操作序列，rules 交给控制面发布。"""

    run_id: str
    scenario_id: str
    operations: tuple[OperationSpec, ...] = ()
    rules: tuple[Any, ...] = ()


@dataclass(frozen=True)
class ScenarioControl:
    """控制面在某一修订号下发布的规则快照；revision 变化即视为新快照。"""

    run_id: str
    scenario_id: str
    revision: int
    rules: tuple[Any, ...] = ()
