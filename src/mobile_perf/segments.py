"""页面分段耗时（page segments）：从 marks 时间序列派生相邻标签之间的耗时。

**为什么需要它**（读码确认的现状边界）：``CollectScope.mark(label)`` 可以无限次
打标，全部进统一时间轴与报告 ``marks``（见 :mod:`mobile_perf.session` 的 ``Mark``
与 :mod:`mobile_perf.report`）；但只有 ``kind=page`` 的标参与耗时判定，且每页只
产出一个 ``page_load_ms``（见 :mod:`mobile_perf.pageflow`）——组件不给分段。
本模块补上这一段：调用方给出分段标签顺序（如
``["open", "first_data", "operable", "done"]``），组件按**相邻标签的时间差**算出
各段耗时。

**如实失败，不静默补零、不跳过**：

- 标签缺失（时间轴上没有该标）→ ``not_tested``，写明缺哪个；
- 同一标签在时间轴上出现多次 → ``not_tested``，不猜该用哪一次；
- 标签时刻不单调（顺序颠倒或重合）→ ``not_tested``，不产出 0 ms 分段；
- ``strict=True`` 时以上三种都抛 :class:`SegmentError`，由宿主选择早失败。

调用契约错误（标签少于两个、标签重复、标签非字符串）与数据无关，一律直接
``ValueError``。

本模块只依赖标准库：``marks`` 既可以是 ``mobile_perf.session.Mark`` 序列，
也可以是报告里的 ``{"label": ..., "elapsedS": ...}`` 字典序列。
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

STATUS_OK = "ok"
STATUS_NOT_TESTED = "not_tested"

# 默认分段标签：页面打开 → 首个有效数据 → 页面可操作 → 操作完成
DEFAULT_LABELS: tuple[str, ...] = ("open", "first_data", "operable", "done")

_MS_PER_S = 1000.0


class SegmentError(ValueError):
    """分段无法从 marks 派生（仅 ``strict=True`` 时抛出）。"""


@dataclass(frozen=True)
class Segment:
    """相邻两个标签之间的一段耗时。"""

    name: str
    start_label: str
    end_label: str
    start_s: float
    end_s: float
    duration_ms: float

    def as_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "startLabel": self.start_label,
            "endLabel": self.end_label,
            "startS": round(self.start_s, 3),
            "endS": round(self.end_s, 3),
            "durationMs": round(self.duration_ms, 3),
        }


@dataclass(frozen=True)
class PageSegments:
    """一次分段派生结果（两态：ok / not_tested）。"""

    status: str
    labels: tuple[str, ...] = ()
    segments: list[Segment] = field(default_factory=list)
    points: tuple[tuple[str, float], ...] = ()
    total_ms: float | None = None
    reason: str | None = None

    @property
    def ok(self) -> bool:
        return self.status == STATUS_OK

    def as_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "reason": self.reason,
            "labels": list(self.labels),
            "points": [
                {"label": label, "elapsedS": round(elapsed, 3)}
                for label, elapsed in self.points
            ],
            "segments": [segment.as_dict() for segment in self.segments],
            "totalMs": None if self.total_ms is None else round(self.total_ms, 3),
        }


def page_segments(
    marks: Sequence[Any],
    labels: Sequence[str] = DEFAULT_LABELS,
    *,
    strict: bool = False,
) -> PageSegments:
    """按标签顺序从 marks 时间序列算出各段耗时（纯函数：不改输入、不碰设备）。

    时间轴上与 ``labels`` 无关的标被忽略（不参与、也不报错）；``labels`` 里要求的
    标签则必须**各出现恰好一次**且时刻严格递增。
    """
    ordered = _validate_labels(labels)
    index: dict[str, list[float]] = {}
    for mark in marks or ():
        point = _mark_point(mark)
        if point is None:
            continue
        index.setdefault(point[0], []).append(point[1])

    missing = [label for label in ordered if label not in index]
    duplicated = [label for label in ordered if len(index.get(label, ())) > 1]
    reasons: list[str] = []
    if missing:
        reasons.append(
            f"缺少标签：{', '.join(missing)}（时间轴上未打这些标，不静默补零）"
        )
    if duplicated:
        details = "；".join(
            f"{label} 出现 {len(index[label])} 次"
            f"（{[round(value, 3) for value in index[label]]}），不猜该用哪一次"
            for label in duplicated
        )
        reasons.append(f"标签重复：{details}")
    if reasons:
        return _fail(ordered, "；".join(reasons), strict)

    points = tuple((label, index[label][0]) for label in ordered)
    for (prev_label, prev_s), (next_label, next_s) in zip(
        points[:-1], points[1:], strict=True
    ):
        if next_s <= prev_s:
            return _fail(
                ordered,
                f"标签时刻不单调：{prev_label}@{prev_s:.3f}s 之后 "
                f"{next_label}@{next_s:.3f}s（顺序颠倒或重合），不产出分段",
                strict,
            )

    segments = [
        Segment(
            name=f"{start_label}->{end_label}",
            start_label=start_label,
            end_label=end_label,
            start_s=start_s,
            end_s=end_s,
            duration_ms=(end_s - start_s) * _MS_PER_S,
        )
        for (start_label, start_s), (end_label, end_s) in zip(
            points[:-1], points[1:], strict=True
        )
    ]
    return PageSegments(
        status=STATUS_OK,
        labels=ordered,
        segments=segments,
        points=points,
        total_ms=(points[-1][1] - points[0][1]) * _MS_PER_S,
    )


def page_segments_from_report(
    report: Mapping[str, Any],
    labels: Sequence[str] = DEFAULT_LABELS,
    *,
    strict: bool = False,
) -> PageSegments:
    """从报告字典的 ``marks`` 派生分段；报告没有时间轴时如实 ``not_tested``。"""
    ordered = _validate_labels(labels)
    marks = report.get("marks") if isinstance(report, Mapping) else None
    if not marks:
        return _fail(ordered, "报告没有 marks 时间轴（本次 run 未打标），无法派生分段", strict)
    return page_segments(marks, ordered, strict=strict)


def _fail(labels: tuple[str, ...], reason: str, strict: bool) -> PageSegments:
    if strict:
        raise SegmentError(reason)
    return PageSegments(status=STATUS_NOT_TESTED, labels=labels, reason=reason)


def _validate_labels(labels: Sequence[str]) -> tuple[str, ...]:
    ordered = tuple(labels)
    if len(ordered) < 2:
        raise ValueError(f"分段至少需要两个标签（起点与终点），收到 {list(ordered)!r}")
    if any(not isinstance(label, str) or not label for label in ordered):
        raise ValueError(f"分段标签必须是非空字符串，收到 {list(ordered)!r}")
    if len(set(ordered)) != len(ordered):
        raise ValueError(f"分段标签不能重复，收到 {list(ordered)!r}")
    return ordered


def _mark_point(mark: Any) -> tuple[str, float] | None:
    """把一个标归一成 (label, elapsed_s)；形状不对返回 None（不猜）。"""
    if isinstance(mark, Mapping):
        label = mark.get("label")
        elapsed = mark.get("elapsedS", mark.get("elapsed_s"))
    else:
        label = getattr(mark, "label", None)
        elapsed = getattr(mark, "elapsed_s", None)
    if not isinstance(label, str) or not label:
        return None
    if isinstance(elapsed, bool) or not isinstance(elapsed, (int, float)):
        return None
    return label, float(elapsed)
