"""采集开销对照（overhead compare）：同一场景「开采集 / 关采集」两次 run 的量化差异。

**为什么需要它**：组件已有的 ``kit.trend`` / ``kit.judge`` 只做**跨 run 趋势**与
**对基线的门禁**，都不回答「开着性能采集本身会不会让被测 App 变卡」。本模块补上
这个 A/B 对照——两次 run（一次开采集 ``on``、一次关采集 ``off``）逐指标算绝对差
与相对差，并按**调用方传入**的阈值给出可判定结论。

口径约定（与 :mod:`mobile_perf.judge` 一致）：

- **阈值归宿主**：``threshold_pct`` 由调用方显式传入，不写死、不入库。不传阈值时
  只给差值、**不判定**（``not_tested``）——绝不把"没给阈值"当成"没差异"。
- **不可判定就是不可判定**：样本不足、任一侧缺该指标、任一侧被标 ``notTested``、
  取值缺失、关采集侧取值为 0（相对差不可算）→ 一律 ``not_tested``，
  不静默当成"无差异"或"通过"。
- **判定用相对差的绝对值**（``|Δ%| <= threshold_pct`` 为 ``within_threshold``）：
  采集开销既可能表现为变慢，也可能表现为某项计数变化；方向由调用方看
  ``delta`` 的符号。

本模块只依赖标准库与指标字典（取单位与双语标签），报告字典是唯一数据入口，
不读库、不连设备、不改输入。
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field, replace
from typing import Any

from . import metrics as metrics_module

STATUS_WITHIN_THRESHOLD = "within_threshold"
STATUS_EXCEEDS_THRESHOLD = "exceeds_threshold"
STATUS_NOT_TESTED = "not_tested"

# 默认比较的指标：帧耗时/卡顿与页面耗时——"采集会不会让 App 变卡"最直接的证据。
# 调用方可用 metrics= 覆盖（阈值与指标选择都归宿主）。
DEFAULT_METRICS: tuple[str, ...] = (
    "app_frame_p90_ms",
    "app_frame_p95_ms",
    "app_frame_p99_ms",
    "app_frame_jank_ratio_pct",
    "app_frame_count",
    "page_load_ms",
)

# 统计口径的样本数下限：低于此值视为不可判定（与 judge.DEFAULT_MIN_SAMPLES 同口径，
# 组件默认常量，min_samples 可按参覆盖）
DEFAULT_MIN_SAMPLES = 10

# 可选的取值字段（metricsSummary 的聚合形状，见 report.summarize_aggregates）
STATISTICS: tuple[str, ...] = ("median", "mean", "p90", "min", "max")


@dataclass(frozen=True)
class MetricOverhead:
    """单个指标的开/关采集对照结论。"""

    metric: str
    unit: str | None = None
    label_zh: str | None = None
    label_en: str | None = None
    statistic: str = "median"
    on_value: float | None = None
    off_value: float | None = None
    on_samples: int = 0
    off_samples: int = 0
    delta: float | None = None
    delta_pct: float | None = None
    threshold_pct: float | None = None
    status: str = STATUS_NOT_TESTED
    reason: str | None = None

    @property
    def tested(self) -> bool:
        return self.status != STATUS_NOT_TESTED

    def as_dict(self) -> dict[str, Any]:
        return {
            "metric": self.metric,
            "unit": self.unit,
            "labelZh": self.label_zh,
            "labelEn": self.label_en,
            "statistic": self.statistic,
            "onValue": self.on_value,
            "offValue": self.off_value,
            "onSamples": self.on_samples,
            "offSamples": self.off_samples,
            "delta": None if self.delta is None else round(self.delta, 6),
            "deltaPct": None if self.delta_pct is None else round(self.delta_pct, 6),
            "thresholdPct": self.threshold_pct,
            "status": self.status,
            "reason": self.reason,
        }


@dataclass(frozen=True)
class OverheadComparison:
    """一次开销对照的完整结论：逐指标结果 + 总体三态。"""

    metrics: list[MetricOverhead] = field(default_factory=list)
    threshold_pct: float | None = None
    statistic: str = "median"
    min_samples: int = DEFAULT_MIN_SAMPLES
    status: str = STATUS_NOT_TESTED
    reason: str | None = None
    on_run_id: str | None = None
    off_run_id: str | None = None

    def as_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "reason": self.reason,
            "thresholdPct": self.threshold_pct,
            "statistic": self.statistic,
            "minSamples": self.min_samples,
            "onRunId": self.on_run_id,
            "offRunId": self.off_run_id,
            "notTestedMetrics": [item.metric for item in self.metrics if not item.tested],
            "metrics": [item.as_dict() for item in self.metrics],
        }


def compare_overhead(
    report_on: dict[str, Any],
    report_off: dict[str, Any],
    *,
    metrics: Sequence[str] | None = None,
    threshold_pct: float | None = None,
    statistic: str = "median",
    min_samples: int = DEFAULT_MIN_SAMPLES,
) -> OverheadComparison:
    """量化「开采集 vs 关采集」的逐指标差异（纯函数：不读库、不连设备、不改输入）。

    ``report_on`` / ``report_off`` 是两次 run 的报告字典（``report.json`` 的形状，
    取 ``metricsSummary``）。``statistic`` 指定比较哪个聚合值（默认 median，与
    judge 同口径）。

    总体结论：任一指标 ``exceeds_threshold`` → ``exceeds_threshold``；没有任何
    指标可判定 → ``not_tested``；否则 ``within_threshold``（未判定的指标逐条留在
    ``metrics[].reason`` 与 ``notTestedMetrics`` 里，不被总体结论吞掉）。

    早失败（调用契约错误，与数据无关）：``statistic`` 非法、``threshold_pct`` 为负、
    ``min_samples < 1``、指标列表为空或含未知 canonical key。
    """
    if statistic not in STATISTICS:
        raise ValueError(f"statistic 只支持 {', '.join(STATISTICS)}，收到 {statistic!r}")
    if threshold_pct is not None and threshold_pct < 0:
        raise ValueError(f"threshold_pct 不能为负数，收到 {threshold_pct!r}")
    if min_samples < 1:
        raise ValueError(f"min_samples 必须 ≥ 1，收到 {min_samples!r}")

    keys = list(dict.fromkeys(metrics if metrics is not None else DEFAULT_METRICS))
    if not keys:
        raise ValueError("至少需要一个待比较的指标")
    unknown = [key for key in keys if key not in metrics_module.METRICS]
    if unknown:
        raise ValueError(
            f"未知指标 {unknown!r}（须为 metrics.METRICS 中的 canonical key）"
        )

    summary_on = report_on.get("metricsSummary") or {}
    summary_off = report_off.get("metricsSummary") or {}
    results = [
        _compare_one(
            key,
            summary_on.get(key),
            summary_off.get(key),
            statistic=statistic,
            threshold_pct=threshold_pct,
            min_samples=min_samples,
        )
        for key in keys
    ]

    exceeds = [item for item in results if item.status == STATUS_EXCEEDS_THRESHOLD]
    tested = [item for item in results if item.tested]
    if exceeds:
        status = STATUS_EXCEEDS_THRESHOLD
        reason = "；".join(
            f"{item.metric} 相对差 {item.delta_pct:.2f}% 超过阈值 {threshold_pct}%"
            for item in exceeds
        )
    elif not tested:
        status = STATUS_NOT_TESTED
        reason = "；".join(f"{item.metric}（{item.reason}）" for item in results)
    else:
        status = STATUS_WITHIN_THRESHOLD
        untested = [item.metric for item in results if not item.tested]
        reason = (
            None
            if not untested
            else f"部分指标未判定：{', '.join(untested)}（逐条原因见 metrics[].reason）"
        )

    return OverheadComparison(
        metrics=results,
        threshold_pct=threshold_pct,
        statistic=statistic,
        min_samples=min_samples,
        status=status,
        reason=reason,
        on_run_id=report_on.get("runId"),
        off_run_id=report_off.get("runId"),
    )


def _compare_one(
    key: str,
    entry_on: Any,
    entry_off: Any,
    *,
    statistic: str,
    threshold_pct: float | None,
    min_samples: int,
) -> MetricOverhead:
    spec = metrics_module.METRICS[key]
    on_value, on_samples, on_problem = _side(entry_on, statistic, min_samples, "开采集")
    off_value, off_samples, off_problem = _side(entry_off, statistic, min_samples, "关采集")
    base = MetricOverhead(
        metric=key,
        unit=spec.unit,
        label_zh=spec.label_zh,
        label_en=spec.label_en,
        statistic=statistic,
        on_value=on_value,
        off_value=off_value,
        on_samples=on_samples,
        off_samples=off_samples,
        threshold_pct=threshold_pct,
    )
    problems = [problem for problem in (on_problem, off_problem) if problem]
    if problems:
        return replace(base, status=STATUS_NOT_TESTED, reason="；".join(problems))

    delta = on_value - off_value
    if off_value == 0:
        return replace(
            base,
            delta=delta,
            status=STATUS_NOT_TESTED,
            reason="关采集侧取值为 0，相对差不可算（不静默当 0%）",
        )
    delta_pct = delta / abs(off_value) * 100.0
    if threshold_pct is None:
        return replace(
            base,
            delta=delta,
            delta_pct=delta_pct,
            status=STATUS_NOT_TESTED,
            reason="未传入 threshold_pct（阈值归宿主），只给差值不判定",
        )
    status = (
        STATUS_WITHIN_THRESHOLD
        if abs(delta_pct) <= threshold_pct
        else STATUS_EXCEEDS_THRESHOLD
    )
    return replace(base, delta=delta, delta_pct=delta_pct, status=status)


def _side(
    entry: Any, statistic: str, min_samples: int, side: str
) -> tuple[float | None, int, str | None]:
    """取一侧的取值与样本数；不可用时返回如实原因（不伪造 0）。"""
    if not isinstance(entry, dict):
        return None, 0, f"{side}侧报告缺少该指标的聚合数据"
    samples = _count(entry.get("sampleCount"))
    if entry.get("notTested"):
        reason = entry.get("notTestedReason") or "未给原因"
        return None, samples, f"{side}侧标注 not_tested：{reason}"
    if samples < min_samples:
        return (
            None,
            samples,
            f"{side}侧样本数 {samples} 低于下限 {min_samples}，统计口径不可判定",
        )
    value = _number(entry.get(statistic))
    if value is None:
        return None, samples, f"{side}侧缺少 {statistic} 取值"
    return value, samples, None


def _count(value: Any) -> int:
    number = _number(value)
    return 0 if number is None else int(number)


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)
