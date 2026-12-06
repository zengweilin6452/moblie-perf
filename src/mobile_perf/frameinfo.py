"""逐帧采集（ticket 15）：从 ``dumpsys gfxinfo <pkg> framestats`` 解析真逐帧耗时。

与工单 14 的卡顿分级（窗口级口径，源自 SoloPi CSV 的每采样窗口最长延迟）并存：
本模块给出**逐帧**的 P50/P90/P99 与超时帧占比，粒度更细但两者不可互算。

真实输出形状（tests/fixtures/gfxinfo/framestats_real.txt 真机样本校准）：

- 正文中可有多个 ``---PROFILEDATA---`` 分段，每段紧跟一行 CSV 表头与若干数据行；
- 时间戳均为**纳秒**；单帧耗时 = ``FrameCompleted - IntendedVsync``；
- ``FrameCompleted`` 为 0 表示该帧尚未完成，跳过（否则会算出负值或巨值）；
- 同一帧可能在多段中重复出现（实测同一次 dump 内以 ``FrameTimelineVsyncId``
  去重后 120 行全唯一），故以该列作去重键。

**表头不可信（真机实测）**：``dumpsys gfxinfo`` 打印的表头把 ``FrameInterval``
与 ``FrameStartTime`` 写反了——表头第 10 列声称是 ``FrameInterval``，实际该位置
是 ``FrameStartTime`` 的纳秒时间戳，真正的周期值在表头第 11 列（``FrameStartTime``）。
数据本身严格按 AOSP ``FrameInfoIndex`` 的列序排列。因此本模块**按位置解析**
（见 ``_COL``），并对取到的周期值做量级校验：超过 1 s 视为取错列，回退到相邻列
找周期量级的值，仍找不到才判为无周期信息。

轮询策略：会话开始时 ``gfxinfo <pkg> reset`` 清零窗口，之后每轮读一次并增量
累积（按 vsync id 去重），会话结束取全量。``dumpsys`` 不触发渲染，间隔 ≥1 s
对被测 App 无实质影响。

**帧完成时刻与时钟域**（工单 19 起需要）：``FrameCompleted`` 是设备
``CLOCK_MONOTONIC`` 纳秒值（不含休眠），与宿主时间轴不同源。故
``FrameSample.completed_s`` 保留设备时钟域原值；换算靠**逐帧轮询自身的锚点**
（``estimate_clock_offset``）：每轮记录宿主时钟中点与该轮读到的最新帧时刻，
二者之差即"设备时钟→宿主时钟"的偏移估计，取各轮最小值——空闲轮只会让最新帧
显得更旧（偏移偏大），渲染密集的轮次最接近真值。

为什么不用 ``/proc/uptime``（工单 19 初版做法，真机验证后废弃）：``/proc/uptime``
是 ``CLOCK_BOOTTIME``（**含**休眠），与 ``CLOCK_MONOTONIC`` 差累计休眠时间。
实测设备累计休眠 3.3 天时两者差 285734 s，整页耗时全部被误判为"页面起点之后
没有帧"。帧锚点法只依赖帧流自身，不需要任何额外时钟源，也不受休眠影响。
"""

from __future__ import annotations

import csv
import io
import threading
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from typing import Any

from . import metrics as metrics_module

# framestats 分段标记与表头首列（真实输出以此二者定位数据区）
_SECTION_MARKER = "---PROFILEDATA---"
_HEADER_FIRST_COLUMN = "Flags"

_NS_PER_MS = 1_000_000.0

# 数据列位置（AOSP FrameInfoIndex 顺序，真机实测数据严格按此排列）。
# 不用表头名索引：dumpsys 打印的表头把 FrameInterval/FrameStartTime 写反了。
_COL = {
    "flags": 0,
    "vsync_id": 1,
    "intended_vsync": 2,
    "issue_draw_commands_start": 14,
    "frame_completed": 16,
    "frame_interval": 11,  # 表头第 10 列声称是它，实为 FrameStartTime 时间戳
}

# 周期值的合法上界（毫秒）：超过即认为取错列（时间戳量级为 1e10 ms）
_MAX_INTERVAL_MS = 1000.0

# 超时帧判据：帧耗时 > 刷新周期 × 该倍数（Android 侧 Janky 的常用近似）
JANK_MULTIPLIER = 1.5

# 冻帧判据（perf-metrics-expansion 02）：单帧耗时 >700ms（Android vitals 冻帧
# 口径）。与工单 14 窗口级「严重卡顿」阈值同值但粒度不同，不可互算。
FROZEN_FRAME_MS = 700.0

# 入库 canonical key（metrics.METRICS 中登记）
METRIC_P50 = "app_frame_p50_ms"
METRIC_P90 = "app_frame_p90_ms"
METRIC_P95 = "app_frame_p95_ms"
METRIC_P99 = "app_frame_p99_ms"
METRIC_MAX = "app_frame_max_ms"
METRIC_JANK_RATIO = "app_frame_jank_ratio_pct"
METRIC_COUNT = "app_frame_count"
METRIC_FROZEN_RATIO = "app_frame_frozen_ratio_pct"
METRIC_JANK_STREAK = "app_frame_jank_streak_max"
METRIC_BUILD_P90 = "app_frame_build_p90_ms"
METRIC_BUILD_P95 = "app_frame_build_p95_ms"
METRIC_BUILD_MAX = "app_frame_build_max_ms"
METRIC_RASTER_P90 = "app_frame_raster_p90_ms"
METRIC_RASTER_P95 = "app_frame_raster_p95_ms"
METRIC_RASTER_MAX = "app_frame_raster_max_ms"
# 永远可产出的会话级指标（只要有帧样本）
STAT_METRIC_KEYS = (
    METRIC_P50, METRIC_P90, METRIC_P95, METRIC_P99, METRIC_MAX, METRIC_JANK_RATIO,
    METRIC_COUNT, METRIC_FROZEN_RATIO, METRIC_JANK_STREAK,
)
# 仅当样本带 build/raster 分界时才产出；缺分界列时不得用帧耗时冒充
PHASE_METRIC_KEYS = (
    METRIC_BUILD_P90, METRIC_BUILD_P95, METRIC_BUILD_MAX,
    METRIC_RASTER_P90, METRIC_RASTER_P95, METRIC_RASTER_MAX,
)

DEFAULT_INTERVAL_S = 2.0
SHELL_TIMEOUT_S = 20.0

@dataclass(frozen=True)
class FrameSample:
    """一帧的耗时与对应刷新周期（毫秒）；vsync_id 用于跨轮去重。

    ``completed_s`` 为该帧 ``FrameCompleted`` 的**设备单调时钟秒**
    （CLOCK_MONOTONIC，不含休眠；工单 19：整页耗时需要帧时刻，不只是帧时长）。
    它仍在设备时钟域，换算到会话时间轴由 ``estimate_clock_offset`` 给出的偏移
    完成（见模块文档）。
    """

    vsync_id: str
    duration_ms: float
    interval_ms: float | None
    completed_s: float | None = None
    build_ms: float | None = None
    raster_ms: float | None = None


def parse_framestats(text: str) -> list[FrameSample]:
    """解析 framestats 文本为逐帧样本（未完成帧跳过，跨段按 vsync id 去重）。

    返回顺序与输出顺序一致；同 id 保留首次出现的那一帧。
    """
    samples: list[FrameSample] = []
    seen: set[str] = set()
    for block in (text or "").split(_SECTION_MARKER):
        rows = _iter_block_rows(block)
        for row in rows:
            sample = _row_to_sample(row)
            if sample is None or sample.vsync_id in seen:
                continue
            seen.add(sample.vsync_id)
            samples.append(sample)
    return samples


def _iter_block_rows(block: str) -> Iterable[list[str]]:
    """在一个 PROFILEDATA 分段内定位表头并逐行产出**按位置的列值列表**。

    表头只用于确认这是 framestats 数据区（首列是 ``Flags``），列名本身不参与
    取值——真机表头的 FrameInterval/FrameStartTime 顺序与实际数据相反。
    """
    lines = block.strip().splitlines()
    if not lines or not lines[0].lstrip().startswith(_HEADER_FIRST_COLUMN):
        return []
    rows: list[list[str]] = []
    for raw in csv.reader(io.StringIO("\n".join(lines[1:]))):
        if len(raw) <= _COL["frame_completed"]:
            continue
        if not raw[_COL["flags"]].strip().lstrip("-").isdigit():
            continue
        rows.append([cell.strip() for cell in raw])
    return rows


def _row_to_sample(row: list[str]) -> FrameSample | None:
    """把一行按位置取值的 CSV 转成 FrameSample；非数值/未完成帧返回 None。"""
    try:
        completed = int(row[_COL["frame_completed"]])
        intended = int(row[_COL["intended_vsync"]])
    except (IndexError, TypeError, ValueError):
        return None
    if completed <= 0 or intended <= 0:
        return None  # 未完成帧（FrameCompleted=0）或字段缺省
    duration_ms = (completed - intended) / _NS_PER_MS
    if duration_ms < 0:
        return None
    build_ms, raster_ms = _phase_ms(row, intended, completed)
    return FrameSample(
        vsync_id=row[_COL["vsync_id"]],
        duration_ms=duration_ms,
        interval_ms=_interval_ms(row),
        completed_s=completed / 1e9,
        build_ms=build_ms,
        raster_ms=raster_ms,
    )


def _phase_ms(
    row: list[str], intended: int, completed: int
) -> tuple[float | None, float | None]:
    """按 IssueDrawCommandsStart 拆出 build/raster；分界列缺失或不合理则两者皆 None。

    分界取「绘制命令下发」时刻：之前是应用侧（输入/动画/遍历/录制），之后是渲染侧。
    两者之和恒等于帧耗时，因此可以互相校验。
    """
    try:
        handoff = int(row[_COL["issue_draw_commands_start"]])
    except (IndexError, TypeError, ValueError):
        return None, None
    if handoff <= 0 or handoff < intended or handoff > completed:
        return None, None
    return (handoff - intended) / _NS_PER_MS, (completed - handoff) / _NS_PER_MS


def _interval_ms(row: list[str]) -> float | None:
    """取该帧的刷新周期（毫秒）；取不到或量级不合理时回退到相邻列。"""
    for index in (_COL["frame_interval"], _COL["frame_interval"] - 1, _COL["frame_interval"] + 1):
        try:
            value = int(row[index]) / _NS_PER_MS
        except (IndexError, TypeError, ValueError):
            continue
        if 0 < value <= _MAX_INTERVAL_MS:
            return value
    return None


def frame_stats(samples: list[FrameSample]) -> dict[str, Any]:
    """把逐帧样本聚成统计结论；无样本返回空字典（不硬造 0 值）。

    jank 判据用**逐帧** FrameInterval（缺失时退回全体中位数）；每帧与其自身
    刷新周期比较，避免可变刷新率下用单一周期误判。

    冻帧/连续段（perf-metrics-expansion 02）：冻帧 = 耗时 >700ms；最长连续
    超时帧段按**采样序列顺序**扫描（未渲染的帧不在 framestats 里，段只覆盖
    采到的帧；跨轮去重保持首见顺序，即时间序）。
    """
    if not samples:
        return {}
    durations = sorted(sample.duration_ms for sample in samples)
    intervals = [sample.interval_ms for sample in samples if sample.interval_ms]
    fallback_interval = metrics_module.percentile(sorted(intervals), 0.5) if intervals else None
    janky = 0
    frozen = 0
    streak = 0
    streak_max = 0
    for sample in samples:
        period = sample.interval_ms or fallback_interval
        if period is not None and sample.duration_ms > period * JANK_MULTIPLIER:
            janky += 1
            streak += 1
            streak_max = max(streak_max, streak)
        else:
            streak = 0
        if sample.duration_ms > FROZEN_FRAME_MS:
            frozen += 1
    count = len(durations)
    return {
        "count": count,
        "p50": metrics_module.percentile(durations, 0.5),
        "p90": metrics_module.percentile(durations, 0.9),
        "p95": metrics_module.percentile(durations, 0.95),
        "p99": metrics_module.percentile(durations, 0.99),
        "max": durations[-1],
        "jankRatioPct": janky / count * 100.0,
        "jankCount": janky,
        "frozenCount": frozen,
        "frozenRatioPct": frozen / count * 100.0,
        "jankStreakMax": streak_max,
        "refreshHz": (1000.0 / fallback_interval) if fallback_interval else None,
        **_phase_stats(samples),
    }


def _phase_stats(samples: list[FrameSample]) -> dict[str, Any]:
    """build/raster 分位；任一侧无分界数据则该侧整体缺省，不以帧耗时冒充。"""
    result: dict[str, Any] = {}
    for prefix, attribute in (("build", "build_ms"), ("raster", "raster_ms")):
        raw = (getattr(sample, attribute) for sample in samples)
        values = sorted(value for value in raw if value is not None)
        if not values:
            continue
        result[f"{prefix}Count"] = len(values)
        result[f"{prefix}P90"] = metrics_module.percentile(values, 0.9)
        result[f"{prefix}P95"] = metrics_module.percentile(values, 0.95)
        result[f"{prefix}Max"] = values[-1]
    return result


def aggregate_from_samples(samples: list[FrameSample]) -> list[dict[str, Any]]:
    """把逐帧样本聚成可入库行；无样本返回空列表。

    前 ``STAT_METRIC_KEYS`` 行永远产出（只要有帧）；build/raster 行只在样本带
    分界数据时追加，缺分界列时如实不产出，不以帧耗时冒充。
    """
    stats = frame_stats(samples)
    if not stats:
        return []
    rows = [
        metrics_module.aggregate_row(METRIC_P50, [stats["p50"]]),
        metrics_module.aggregate_row(METRIC_P90, [stats["p90"]]),
        metrics_module.aggregate_row(METRIC_P95, [stats["p95"]]),
        metrics_module.aggregate_row(METRIC_P99, [stats["p99"]]),
        metrics_module.aggregate_row(METRIC_MAX, [stats["max"]]),
        metrics_module.aggregate_row(METRIC_JANK_RATIO, [stats["jankRatioPct"]]),
        metrics_module.aggregate_row(METRIC_COUNT, [float(stats["count"])]),
        metrics_module.aggregate_row(METRIC_FROZEN_RATIO, [stats["frozenRatioPct"]]),
        metrics_module.aggregate_row(METRIC_JANK_STREAK, [float(stats["jankStreakMax"])]),
    ]
    for key, stat_key in (
        (METRIC_BUILD_P90, "buildP90"),
        (METRIC_BUILD_P95, "buildP95"),
        (METRIC_BUILD_MAX, "buildMax"),
        (METRIC_RASTER_P90, "rasterP90"),
        (METRIC_RASTER_P95, "rasterP95"),
        (METRIC_RASTER_MAX, "rasterMax"),
    ):
        if stat_key in stats:
            rows.append(metrics_module.aggregate_row(key, [stats[stat_key]]))
    return rows


def write_frames_csv(path, samples: list[FrameSample]) -> Any:
    """把逐帧样本落盘为 artifacts CSV（vsync_id/耗时/刷新周期/build/raster），供报告重建。"""
    from pathlib import Path

    path = Path(path)
    if not samples:
        return path
    with path.open("w", encoding="utf-8", newline="") as fh:
        writer = csv.writer(fh)
        writer.writerow(
            ["vsync_id", "duration_ms", "interval_ms", "completed_s", "build_ms", "raster_ms"]
        )
        for sample in samples:
            writer.writerow(
                [
                    sample.vsync_id,
                    round(sample.duration_ms, 3),
                    "" if sample.interval_ms is None else round(sample.interval_ms, 3),
                    "" if sample.completed_s is None else round(sample.completed_s, 6),
                    "" if sample.build_ms is None else round(sample.build_ms, 3),
                    "" if sample.raster_ms is None else round(sample.raster_ms, 3),
                ]
            )
    return path


# ---------- 轮询器：独立线程旁路采集，不持有 gate 设备权 ----------

DeviceCaller = Callable[..., Any]  # call_device(args, timeout_s) -> .stdout/.returncode


@dataclass
class FrameResult:
    """一次逐帧轮询的结论：样本、轮询/失败计数与 reset 是否成功。

    ``offset`` 是设备时钟到宿主时间轴的偏移估计（``estimate_clock_offset``），
    窗口内一帧都没读到时为 None——此时整页耗时也无法判定，调用方据此如实降级。
    """

    samples: list[FrameSample] = field(default_factory=list)
    rounds: int = 0
    errors: int = 0
    reset_ok: bool = False
    offset: dict[str, Any] | None = None


class FramePoller:
    """逐帧轮询器：reset 清零后按间隔增量读取 framestats。

    与 SupplementPoller 同构（独立线程、单次 adb 短事务、不持 gate 设备权）；
    跨轮按 vsync id 去重，故每轮读到的重复帧不会重复计数。
    """

    def __init__(
        self,
        *,
        adb_path: str,
        serial: str,
        target: str,
        interval_s: float = DEFAULT_INTERVAL_S,
        call_device: DeviceCaller | None = None,
        sleep: Callable[[float], None] = time.sleep,
        elapsed: Callable[[], float] = time.monotonic,
    ):
        if interval_s <= 0:
            raise ValueError("interval_s 必须为正数")
        self.adb_path = adb_path
        self.serial = serial
        self.target = target
        self.interval_s = interval_s
        self._call = call_device or _default_call_device(adb_path)
        self._sleep = sleep
        # 宿主时钟：每轮记一次中点，与当轮最新帧时刻配对成锚点（见模块文档）
        self._elapsed = elapsed
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._result = FrameResult()
        self._seen: set[str] = set()
        self._anchors: list[dict[str, float]] = []

    @property
    def rounds(self) -> int:
        return self._result.rounds

    def start(self) -> None:
        """清零窗口并开始轮询（reset 失败只记录，不阻断采集）。"""
        if self._thread is not None:
            raise RuntimeError("poller already started")
        self._result.reset_ok = self._reset()
        self._thread = threading.Thread(
            target=self._run, name="mobile-perf-frames", daemon=True
        )
        self._thread.start()

    def stop(self, join_timeout_s: float = 30.0) -> FrameResult:
        self._stop_event.set()
        if self._thread is not None:
            self._thread.join(timeout=join_timeout_s)
            self._thread = None
        return FrameResult(
            samples=list(self._result.samples),
            rounds=self._result.rounds,
            errors=self._result.errors,
            reset_ok=self._result.reset_ok,
            offset=estimate_clock_offset(self._anchors),
        )

    def _reset(self) -> bool:
        try:
            output = self._call(
                ["-s", self.serial, "shell", "dumpsys", "gfxinfo", self.target, "reset"],
                SHELL_TIMEOUT_S,
            )
        except Exception:  # noqa: BLE001 - reset 失败只影响窗口起点，不阻断
            return False
        return int(getattr(output, "returncode", 1)) == 0

    def _run(self) -> None:
        while not self._stop_event.is_set():
            self._round()
            self._stop_event.wait(self.interval_s)

    def _round(self) -> None:
        self._result.rounds += 1
        before = self._elapsed()
        try:
            output = self._call(self._round_args(), SHELL_TIMEOUT_S)
        except Exception:  # noqa: BLE001 - 单轮失败只计数，不中断旁路采集
            self._result.errors += 1
            return
        after = self._elapsed()
        if int(getattr(output, "returncode", 1)) != 0:
            self._result.errors += 1
            return
        parsed = parse_framestats(getattr(output, "stdout", "") or "")
        # 锚点用**本轮读到的全部帧**的最新时刻（不是去重后的新增帧）：同一帧在
        # 后续轮次重复出现时，它的时刻仍然证明"设备此刻离这个时刻不远"
        completed = [s.completed_s for s in parsed if s.completed_s is not None]
        if completed:
            self._anchors.append(
                {
                    "hostMidS": (before + after) / 2.0,
                    "maxFrameS": max(completed),
                    # 本轮 adb 往返：最新帧若产生于本轮，其时刻必落在该区间内，
                    # 故中点配对的不确定度是半个往返（见 estimate_clock_offset）
                    "callS": max(0.0, after - before),
                }
            )
        for sample in parsed:
            if sample.vsync_id in self._seen:
                continue
            self._seen.add(sample.vsync_id)
            self._result.samples.append(sample)

    def _round_args(self) -> list[str]:
        return [
            "-s",
            self.serial,
            "shell",
            "dumpsys",
            "gfxinfo",
            self.target,
            "framestats",
        ]


def _default_call_device(adb_path: str) -> DeviceCaller:
    from .adb import default_call_device

    return default_call_device(adb_path)


def estimate_clock_offset(anchors: list[dict[str, float]]) -> dict[str, Any] | None:
    """从逐帧轮询的锚点估计「设备时钟 → 宿主时间轴」的偏移（工单 19）。

    每个锚点是一轮轮询的 ``{"hostMidS": 宿主时钟中点, "maxFrameS": 该轮读到的
    最新帧完成时刻}``，二者相减即该轮的偏移候选：``hostMidS - maxFrameS``。

    取**最小值**而不是中位/均值：最新帧只会比"此刻"更旧（App 空闲时更旧得多），
    所以每轮候选都 ≥ 真值，最小者最接近真值。渲染密集的轮次（页面加载期间）
    误差在一帧量级，远小于 300 ms 的静默判据。

    ``spreadMs`` 是候选的极差——它反映窗口内的空闲程度，不是误差上界；锚点
    只有一轮时无参考价值，置 0。``precisionMs`` 才是可信度：最新帧若产生于该轮
    adb 往返之内，其时刻必落在区间里，中点配对的误差不超过**半个往返**。

    没有锚点返回 None（调用方据此如实降级）。
    """
    candidates = [
        (float(anchor["hostMidS"]) - float(anchor["maxFrameS"]), anchor)
        for anchor in anchors
        if anchor.get("hostMidS") is not None and anchor.get("maxFrameS") is not None
    ]
    if not candidates:
        return None
    best, best_anchor = min(candidates, key=lambda item: item[0])
    values = [value for value, _anchor in candidates]
    return {
        "offsetS": best,
        "anchors": len(candidates),
        "spreadMs": round((max(values) - best) * 1000.0, 3),
        "precisionMs": round(float(best_anchor.get("callS") or 0.0) * 500.0, 3),
        "source": "frame_anchor",
    }
