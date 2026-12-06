"""门面：组装 adb 解析、Harness 适配层、采集会话与归档，提供 run_collect 编排。"""

from __future__ import annotations

import dataclasses
import logging
import time
from collections.abc import Callable, Sequence
from datetime import datetime
from pathlib import Path
from typing import Any, Protocol

from . import battery as battery_module
from . import collector, solo
from . import frameinfo as frameinfo_module
from . import jank as jank_module
from . import judge as judge_module
from . import leak as leak_module
from . import logwatch as logwatch_module
from . import metrics as metrics_module
from . import netprof as netprof_module
from . import overhead as overhead_module
from . import pageflow as pageflow_module
from . import report as report_module
from . import segments as segments_module
from . import startup as startup_module
from . import supplement as supplement_module
from .adb import default_repo_root, resolve_adb
from .gate import DeviceGate, FileLockGate
from .har_writer import CaptureOptions
from .judge import JudgeSpec, Verdict
from .judge import judge as _judge_report
from .keeper import (
    CheckResult,
    Keeper,
    ReadinessReport,
    parse_foreground_component,
    parse_foreground_package,
)
from .session import CollectSession, SessionSpec
from .store import PerfStore

logger = logging.getLogger(__name__)

KEEPER_BORROW_PURPOSE = "mobile_perf.keeper"

DEFAULT_KEEP_RUNS = 200
DEFAULT_KEEP_DAYS = 30.0

# collect() kwargs 的未传哨兵：与 SessionSpec 字段区分"显式覆盖"与"沿用 spec/默认"
_UNSET: Any = object()


def _resolve_capture_options(
    capture_har: bool, capture_options: CaptureOptions | None
) -> CaptureOptions:
    """合并开关与细项选项；任意一个开启即生效，默认返回关闭态。"""
    options = capture_options if capture_options is not None else CaptureOptions()
    if capture_har and not options.enabled:
        options = dataclasses.replace(options, enabled=True)
    return options if options.enabled else CaptureOptions()


class CollectError(RuntimeError):
    """采集闭环失败（启动、停止、pull 校验等任一环节）。"""


class TrendError(RuntimeError):
    """趋势查询失败（未知指标、无数据等）。"""


class ProfileMismatchError(TrendError):
    """跨设备档案的趋势查询未显式传参（Q6：口径不一致默认拒绝）。"""


# 趋势查询的单包 run 上限（与 store.fetch_sessions 的 LIMIT 对应）
TREND_MAX_RUNS = 1000


def _resolve_profile(
    pkg: str,
    sessions: list[dict[str, Any]],
    profile: str | None,
    *,
    getter: Callable[[dict[str, Any]], Any] | None = None,
    label: str = "设备档案",
    argname: str = "profile",
) -> tuple[list[dict[str, Any]], bool]:
    """跨口径维度选择（trend 与 leak_trend 共用，Q6 语义唯一来源）。

    维度由 ``getter`` 决定：默认取 ``device_profile``；工单 20 起网络档位
    复用同一语义（getter 取 ``net_profile`` 的档位名，label 换成"网络档位"）。
    profile 未传且 run 跨多个档位值 → ProfileMismatchError；显式传 profile
    时只保留该档位的 run，其余被排除则返回 mismatch=True。
    """
    if getter is None:
        getter = lambda session: session.get("device_profile")  # noqa: E731
    tiers = {getter(session) for session in sessions}
    if profile is None:
        if len(tiers) > 1:
            shown = ", ".join(sorted(str(item) for item in tiers))
            raise ProfileMismatchError(
                f"包 {pkg} 的 run 跨多个{label}（{shown}），口径不一致；"
                f"请显式传 {argname}= 指定{label}后重试"
            )
        return sessions, False
    chosen = [session for session in sessions if getter(session) == profile]
    if not chosen:
        raise TrendError(
            f"包 {pkg} 没有{label}={profile!r} 的 run；"
            f"已有: {', '.join(sorted(str(item) for item in tiers)) or '未记录'}"
        )
    return chosen, tiers != {profile}


def _net_tier_of(session: dict[str, Any]) -> str | None:
    """session 的网络档位名（无弱网记录的 run 归为 None 档参与口径判断）。"""
    net_profile = session.get("net_profile")
    if isinstance(net_profile, dict):
        return net_profile.get("name")
    if isinstance(net_profile, str):
        return net_profile
    return None


def _report_net_tier(report: dict[str, Any]) -> str | None:
    """报告的网络档位名（无弱网 run 的 network 段为空，归 None 档）。"""
    profile = (report.get("network") or {}).get("profile")
    if isinstance(profile, dict):
        return profile.get("name")
    return None


class CollectBackend(Protocol):
    """采集后端最小契约：kit 只依赖这两个方法，便于注入替身。"""

    def start(self, target: str, items: list[str]) -> str: ...

    def stop(self, session_id: str, output_dir: str) -> dict[str, Any]: ...


class HarnessBackend:
    """以 solo 适配层为后端的默认实现（ADR-0002：子进程调用 Harness）。"""

    def __init__(
        self,
        adb_path: str,
        serial: str,
        repo_root: str | Path | None = None,
    ):
        self.adb_path = adb_path
        self.serial = serial
        self._repo_root = repo_root

    def start(self, target: str, items: list[str]) -> str:
        result = solo.perf_start(
            self.adb_path, self.serial, target, items, repo_root=self._repo_root
        )
        if not result.success:
            raise CollectError(
                f"perf-start 失败: {result.data.get('error', result.stderr.strip() or '未知错误')}"
            )
        session_id = solo.perf_start_session_id(result.data)
        if session_id is None:
            raise CollectError("Harness 未返回 sessionId，无法停止采集")
        return session_id

    def stop(self, session_id: str, output_dir: str) -> dict[str, Any]:
        result = solo.perf_stop(
            self.adb_path, self.serial, session_id, output_dir, repo_root=self._repo_root
        )
        if not result.success:
            raise CollectError(
                f"perf-stop 失败: {result.data.get('error', result.stderr.strip() or '未知错误')}"
            )
        return result.data


class CollectScope:
    """交互式采集窗口（设计方案 §6.2）：with 块内宿主驱动 UI 并 mark 打标。

    __exit__ 无条件 finalize：宿主（如 pytest 用例）在块内失败也拿到完整
    报告，端侧采集不会悬挂；finalize 幂等，显式调用与退出清理共用一次收口。
    前台守卫（foreground_restore，默认开启，Q16 专项）：Harness perf-start
    经 SoloPi Scheme 控制面启动采集，可能改变前台——作用域记下 start 前的
    前台组件，start/stop 之后检测到漂移即还原（am start 组件或 monkey 启动），
    事件随 run 入库（kind=foreground）供判读与专项验收。
    """

    def __init__(
        self,
        kit: PerfKit,
        *,
        target: str,
        items: list[str],
        host_run_id: str | None,
        runs_dir: Path | None,
        supplement: bool,
        supplement_interval_s: float,
        start_mode: str | None = None,
        jank_thresholds_ms: dict[str, float] | None = None,
        frame_poll: bool = False,
        frame_interval_s: float = frameinfo_module.DEFAULT_INTERVAL_S,
        net_profile: netprof_module.NetProfile | None = None,
        net_tier: str = netprof_module.TIER_PASSTHROUGH,
        net_mitmdump: str | None = None,
        net_port: int = netprof_module.DEFAULT_PORT,
        capture: CaptureOptions | None = None,
        segment_labels: Sequence[str] | None = None,
    ):
        self._kit = kit
        self.target = target
        self.items = list(items)
        self._host_run_id = host_run_id
        self._supplement = supplement
        self._supplement_interval_s = supplement_interval_s
        self._frame_poll = frame_poll
        self._frame_interval_s = frame_interval_s
        self._net_profile = net_profile
        self._net_tier = net_tier
        self._net_mitmdump = net_mitmdump
        self._net_port = net_port
        self._capture = capture if capture is not None else CaptureOptions()
        # 页面分段标签（segments）：None=不产出 segments 键；给了标签就在 finalize
        # 时从 marks 时间轴派生分段耗时，缺失/乱序/重复如实 not_tested
        self._segment_labels = (
            tuple(segment_labels) if segment_labels is not None else None
        )
        # 抓包与弱网正交：没有显式档位时仅内部用 none+decrypt 起代理，
        # sessions.net_profile 仍写 None，报告用 captureOnly 标注
        self._capture_only = False
        self._net_profiler: netprof_module.NetProfiler | None = None
        self._start_mode = start_mode
        self._jank_thresholds_ms = (
            jank_module.validate_thresholds(jank_thresholds_ms)
            if jank_thresholds_ms is not None
            else None
        )
        self._run_id = host_run_id or collector.new_run_id()
        runs_dir_path = Path(runs_dir) if runs_dir is not None else kit.runs_dir
        self._run_dir = collector.create_run_dir(runs_dir_path, self._run_id)
        self._artifacts_dir = self._run_dir / "artifacts"
        self._session: CollectSession | None = None
        self._poller: Any | None = None
        self._frame_poller: Any | None = None
        self._watcher: Any | None = None
        self._watch_warnings: list[dict[str, Any]] = []
        # 启动期辅助组件（补采/逐帧）构造或启动失败（P1-07）：降级为事件，
        # 不让 __enter__ 中断把已启动的 SoloPi 会话悬挂
        self._setup_warnings: list[dict[str, Any]] = []
        self.foreground_before: dict[str, Any] | None = None
        self.foreground_events: list[dict[str, Any]] = []
        self.startup: startup_module.StartupResult | None = None
        self.report: dict[str, Any] | None = None
        self._finalized = False

    @property
    def run_id(self) -> str:
        return self._run_id

    def mark(self, label: str):
        if self._session is None:
            raise RuntimeError("cannot mark before collect scope is entered")
        return self._session.mark(label)

    def mark_page(self, page: str):
        """声明页面起点（工单 19）：整页加载耗时从这一刻算起。

        与 ``mark`` 共用统一时间轴，只是落 ``kind=page``；需要 ``frame_poll=True``
        才有帧完成时刻可用——没开逐帧时页面打标照常记入时间轴，但
        ``page_load_ms`` 会如实 ``not_tested`` 并说明原因。
        """
        if self._session is None:
            raise RuntimeError("cannot mark_page before collect scope is entered")
        return self._session.mark_page(page)

    def __enter__(self) -> CollectScope:
        kit = self._kit
        backend = kit.backend
        if kit.foreground_restore:
            self.foreground_before = kit._read_foreground_state()
        # 网络剖面（ticket 17）：在采集窗口开始前施加，代理不可用/端口占用等
        # 情况不抛错——如实降级，由 finalize 落 not_tested 原因与事件。
        # APP 抓包（正交）：即使没有弱网档位也要起代理，内部用 none+decrypt，
        # 但不写 sessions.net_profile、报告用 captureOnly 标注。
        if self._net_profile is not None:
            self._net_profiler = kit._start_net_profile(
                self._net_profile,
                self._run_dir,
                self._net_mitmdump,
                self._net_port,
                self._net_tier,
                self._capture,
            )
        elif self._capture.enabled:
            self._capture_only = True
            self._net_profiler = kit._start_net_profile(
                netprof_module.build_profile("none"),
                self._run_dir,
                self._net_mitmdump,
                self._net_port,
                netprof_module.TIER_DECRYPT,
                self._capture,
            )
        self._session = CollectSession(
            target=self.target,
            items=self.items,
            serial=kit.serial,
            start=lambda: kit._borrowed(
                "mobile_perf.start", lambda: backend.start(self.target, self.items)
            ),
            stop=lambda session_id, output_dir: kit._borrowed(
                "mobile_perf.stop_pull",
                lambda: backend.stop(session_id, output_dir),
            ),
            clock=kit._clock,
        )
        self._session.start()
        kit._supplement_offset = (0.0, "assumed")
        try:
            self._poller = kit._start_supplement(
                self._supplement, self._supplement_interval_s, self.target
            )
        except Exception as exc:  # noqa: BLE001 - 补采失败只降级，不悬挂 SoloPi 会话（P1-07）
            self._poller = None
            self._setup_warnings.append({"component": "supplement", "reason": str(exc)})
        # 逐帧采集（ticket 15）：reset 清零窗口后按间隔增量读 framestats，
        # 独立线程、不持 gate 设备权；失败如实降级为事件，不阻断采集闭环
        try:
            self._frame_poller = kit._start_frame_poll(
                self._frame_poll,
                self._frame_interval_s,
                self.target,
                # 与页面打标同一条时间轴（会话相对秒）：锚点的宿主侧若不是这个
                # 口径，换算出来的帧时刻就落在另一个时间原点，整页耗时会整段偏
                elapsed=self._session.elapsed_s,
            )
        except Exception as exc:  # noqa: BLE001 - 逐帧失败只降级，不悬挂 SoloPi 会话（P1-07）
            self._frame_poller = None
            self._setup_warnings.append({"component": "frame_poll", "reason": str(exc)})
        self._watcher = kit._start_crash_watch(self.target, self._watch_warnings)
        kit._guard_foreground(self, phase="after_start")
        # 启动编排（ticket 12）：发生在 SoloPi 采集窗口内，启动期资源曲线
        # 覆盖启动时刻；失败如实降级为事件，不阻断采集闭环
        if self._start_mode:
            self.startup = self._run_startup(self._start_mode)
        return self

    def _run_startup(self, mode: str) -> startup_module.StartupResult:
        """在采集窗口内执行启动编排；每条设备命令各为短事务借用（ADR-0001）。

        设备命令带 ``-s <serial> shell`` 前缀（组件设备通道统一约定）。
        """
        kit = self._kit

        def shell(args: list[str], timeout_s: float = 15.0) -> Any:
            prefixed = ["-s", kit.serial, "shell", *args]
            return kit._borrowed(
                "mobile_perf.startup", lambda: kit._shell(prefixed, timeout_s)
            )

        result = startup_module.run_startup(
            shell=shell,
            target=self.target,
            mode=mode,
            sleep=kit._sleep,
            elapsed=self._session.elapsed_s,
        )
        if result.error:
            logger.warning("启动编排（%s）失败: %s", mode, result.error)
        return result

    def _write_failure_report(self, kit, error: Exception) -> None:
        """SoloPi 停止失败也产出最小失败报告与事件证据（P1-07 复核缺口）。

        正常链路依赖 SessionRecord（产物校验/聚合/归档），停止失败时这些都不
        存在；此处只产出会话级最小报告：``collect_error`` 事件入统一时间轴、
        ``status=failed`` 的 session 行、report.json/report.html 落盘——
        一次失败的性能采集不能完全没有失败报告。异常随后仍由 finalize 抛出。
        """
        store = kit.store
        # 先落 session 行再落事件：events.run_id 外键引用 sessions，
        # 顺序反了会触发外键约束失败（P1-07 复核修复时实测踩坑）
        try:
            store.record_session(
                {
                    "run_id": self._run_id,
                    "target": self.target,
                    "items": self.items,
                    "serial": kit.serial,
                    "started_at": (self._session.started_at if self._session else None) or "",
                    "duration_s": self._session.elapsed_s() if self._session else None,
                    "status": "failed",
                    "run_dir": str(self._run_dir),
                }
            )
        except Exception:  # noqa: BLE001 - session 行入库失败不阻断失败报告落盘
            logger.exception("run %s 失败 session 行入库失败", self._run_id)
        try:
            store.record_event(
                self._run_id,
                kind="collect_error",
                detail={
                    "component": "solopi_stop",
                    "reason": str(error),
                    "errorType": type(error).__name__,
                },
            )
        except Exception:  # noqa: BLE001 - 事件入库失败不阻断失败报告落盘
            logger.exception("run %s collect_error 事件入库失败", self._run_id)
        meta = {
            "runId": self._run_id,
            "target": self.target,
            "items": self.items,
            "serial": kit.serial,
            "startedAt": (self._session.started_at if self._session else None) or "",
            "stoppedAt": (self._session._now() if self._session else None) or "",
            "durationS": self._session.elapsed_s() if self._session else None,
        }
        report = report_module.build_report(
            meta=meta,
            record={},
            artifacts=[],
            events=store.fetch_events(self._run_id),
        )
        report_module.write_report(self._run_dir, report)
        report_module.write_html(self._run_dir, report)
        self.report = report

    def __exit__(self, exc_type, exc, tb) -> bool:
        self.finalize()
        return False  # 块内异常原样传播；报告已在 finalize 产出

    def finalize(self) -> dict[str, Any]:
        """停止采集并走归档/入库/报告全链路；幂等，返回本次 run 的报告。"""
        if self._finalized:
            return self.report
        self._finalized = True
        kit = self._kit
        supplement_result = None
        frame_result = None
        # 先停补采/逐帧轮询再停端侧采集：两者窗口与 SoloPi 采集窗口对齐，
        # 也避免 stop/pull 借用设备期间继续旁路 dumpsys。
        # 两者的停止彼此独立（P1-07）：单边失败记事件，不阻断后续设备恢复
        if self._poller is not None:
            try:
                supplement_result = self._poller.stop()
            except Exception as exc:  # noqa: BLE001 - 停止失败不阻断设备恢复
                self._setup_warnings.append(
                    {"component": "supplement_stop", "reason": str(exc)}
                )
        if self._frame_poller is not None:
            try:
                frame_result = self._frame_poller.stop()
            except Exception as exc:  # noqa: BLE001 - 停止失败不阻断设备恢复
                self._setup_warnings.append(
                    {"component": "frame_poll_stop", "reason": str(exc)}
                )
        # 弱网环境必须先恢复再停采集：stop/pull 期间设备仍要能正常联网，
        # 否则 pull 会被自己的代理拖慢甚至失败。恢复结果随 meta 落库。
        net_session = (
            self._net_profiler.stop() if self._net_profiler is not None else None
        )
        # SoloPi 停止失败（超时/断连）不跳过剩余恢复：前台守卫与监听回收
        # 先走完，异常再原样抛给宿主（P1-07：恢复独立，失败不吞）
        session_stop_error: Exception | None = None
        try:
            record = self._session.stop(str(self._artifacts_dir))
        except Exception as exc:  # noqa: BLE001 - 走完剩余恢复后再抛
            record = None
            session_stop_error = exc
        finally:
            # 监听是旁路进程：采集停止后立即回收，不悬挂
            watch_events = kit._stop_crash_watch(self._watcher)
        kit._guard_foreground(self, phase="after_stop")
        if session_stop_error is not None:
            self._write_failure_report(kit, session_stop_error)
            raise session_stop_error

        artifact_files = collector.validate_artifacts(self._artifacts_dir)

        # pull 完整性：设备端逐文件行数校验；通过才删设备端会话目录
        remote_dir = (
            record.stop_payload.get("outputPath")
            if isinstance(record.stop_payload, dict)
            else None
        )
        integrity_report = None
        device_removed = False
        if remote_dir:
            integrity_report, device_removed = collector.cleanup_after_pull(
                str(kit.adb_path),
                kit.serial,
                remote_dir,
                self._artifacts_dir,
                runner=kit._adb_runner,
            )
            device_row_check = "passed" if integrity_report.ok else "failed"
        else:
            device_row_check = "skipped"  # 载荷未带设备端路径（如注入替身后端）
        integrity = {
            "deviceRowCheck": device_row_check,
            "deviceDirRemoved": device_removed,
        }
        if integrity_report is not None and not integrity_report.ok:
            integrity["mismatches"] = integrity_report.mismatches
            if integrity_report.probe_error:
                integrity["probeError"] = integrity_report.probe_error

        # 聚合只吃本地已 pull 的数据；原始 CSV 永不入库
        aggregates = collector.aggregate_artifacts(self._artifacts_dir)

        # 补采合并：样本落 artifacts（供报告重建 elapsed 时间轴），聚合并入本 run
        supplement_info: dict[str, Any] = {"enabled": bool(self._poller)}
        supplement_aggregates: list[dict[str, Any]] = []
        if supplement_result is not None:
            supplement_info.update(
                {
                    "intervalS": self._supplement_interval_s,
                    "rounds": supplement_result.rounds,
                    "errors": supplement_result.errors,
                    "degraded": supplement_result.degraded,
                    # 实际生效的 GPU 利用率数据源（kgsl_gpubusy / dumpsys_gpu）；
                    # 两个源都没拿到时为 None，与 degraded 里的逐级原因配合看
                    "gpuSource": supplement_result.gpu_source,
                    "clockOffsetS": kit._supplement_offset[0],
                    "clockOffsetSource": kit._supplement_offset[1],
                }
            )
            if supplement_result.samples:
                supplement_aggregates = supplement_module.aggregate_samples(
                    supplement_result.samples
                )
            if supplement_aggregates:
                csv_path = supplement_module.write_supplement_csv(
                    self._artifacts_dir / "supplement_thermal_gpu.csv",
                    supplement_result.samples,
                )
                supplement_info["csv"] = str(csv_path)

        # 卡顿分级（ticket 14）：从同一批 artifacts 的「最长延迟时间」逐窗口值
        # 分桶计数；无 FPS 数据时为空，不硬造 0 值。走现有聚合入库通道。
        jank_aggregates = jank_module.aggregate_from_artifacts(
            self._artifacts_dir, self._jank_thresholds_ms
        )
        # 场景耗电量（perf-metrics-expansion 01）：实时电流时序积分，只计放电段；
        # 无 Battery 采集/样本不足时为空，由下方 not_tested 标注说明原因
        battery_aggregates = battery_module.aggregate_from_artifacts(self._artifacts_dir)
        # crash/ANR 会话计数（perf-metrics-expansion 03）：监听正常才出数
        # （0 有效）；未启动/停止失败（None）→ 下方标 not_tested，不伪造 0
        stability_counts = (
            logwatch_module.count_events(watch_events, self.target)
            if watch_events is not None
            else None
        )
        stability_aggregates = (
            logwatch_module.aggregate_rows(stability_counts)
            if stability_counts is not None
            else []
        )
        # 逐帧口径（ticket 15）：framestats 的逐帧耗时统计；无帧（后台/零渲染）
        # 时为空，不硬造 0 值，如实降级为事件
        frame_aggregates: list[dict[str, Any]] = []
        frame_meta: dict[str, Any] | None = None
        if frame_result is not None:
            frame_meta = {
                "enabled": True,
                "intervalS": self._frame_interval_s,
                "rounds": frame_result.rounds,
                "errors": frame_result.errors,
                "resetOk": frame_result.reset_ok,
                "frameCount": len(frame_result.samples),
            }
            stats = frameinfo_module.frame_stats(frame_result.samples)
            if stats:
                frame_meta["refreshHz"] = stats["refreshHz"]
                frame_meta["jankMultiplier"] = frameinfo_module.JANK_MULTIPLIER
                frame_meta["jankCount"] = stats["jankCount"]
                frame_meta["frozenThresholdMs"] = frameinfo_module.FROZEN_FRAME_MS
                frame_meta["frozenCount"] = stats["frozenCount"]
                frame_meta["jankStreakMax"] = stats["jankStreakMax"]
                frame_aggregates = frameinfo_module.aggregate_from_samples(
                    frame_result.samples
                )
                frameinfo_module.write_frames_csv(
                    self._artifacts_dir / "frames_gfxinfo.csv", frame_result.samples
                )
        # 整页加载耗时（ticket 19）：页面打标 + 帧完成时刻 → 末帧稳定口径。
        # 帧时刻在设备单调时钟域（CLOCK_MONOTONIC），偏移由逐帧轮询自身的锚点
        # 估计（frameinfo.estimate_clock_offset）；没有帧锚点就不换算，如实
        # not_tested（不拿错位的时刻硬算）
        page_results: list[pageflow_module.PageLoad] = []
        page_meta: dict[str, Any] | None = None
        page_marks = self._session.page_marks()
        if page_marks:
            offset = frame_result.offset if frame_result is not None else None
            observed_until_s = self._session.elapsed_s()
            if (
                offset is not None
                and observed_until_s is not None
                and frame_result is not None
            ):
                frame_times_s = [
                    sample.completed_s + offset["offsetS"]
                    for sample in frame_result.samples
                    if sample.completed_s is not None
                ]
                page_results = [
                    pageflow_module.page_load(
                        mark.label,
                        mark.elapsed_s,
                        frame_times_s,
                        observed_until_s=observed_until_s,
                    )
                    for mark in page_marks
                ]
            page_meta = {
                "quietGapMs": pageflow_module.QUIET_GAP_MS,
                "timeoutMs": pageflow_module.PAGE_TIMEOUT_MS,
                # 时钟换算的可信度必须写出来：没换算 ≠ 没页面
                "clockOffsetS": None if offset is None else round(offset["offsetS"], 6),
                "clockOffsetSource": (
                    "frame_anchor"
                    if offset is not None
                    else ("no_frame_poll" if frame_result is None else "no_frames_anchor")
                ),
                "clockAnchorCount": None if offset is None else offset["anchors"],
                "clockSpreadMs": None if offset is None else offset["spreadMs"],
                # 可信度：半个 adb 往返，整页耗时上的常数偏置不超过它
                "clockPrecisionMs": None if offset is None else offset["precisionMs"],
                "pages": [result.as_dict() for result in page_results],
            }
            if page_results:
                page_meta["status"] = "ok" if any(r.ok for r in page_results) else "degraded"
        page_aggregates: list[dict[str, Any]] = []
        if page_results:
            row = pageflow_module.aggregate_row(page_results)
            if row is not None:
                page_aggregates = [row]
        # 页面分段耗时：只按宿主显式给的标签顺序派生相邻标签时间差；标签缺失/
        # 乱序/重复一律如实 not_tested（不静默补零），结论随 meta 与报告落盘
        segments_meta: dict[str, Any] | None = None
        if self._segment_labels is not None:
            segments_meta = segments_module.page_segments(
                record.marks, self._segment_labels
            ).as_dict()
        # 弱网连接级耗时（ticket 17）：只有代理侧日志真的看到连接才有值；
        # 未生效时不出数，由下方 not_tested 标注与事件说明原因
        net_aggregates: list[dict[str, Any]] = []
        api_aggregates: list[dict[str, Any]] = []
        net_meta: dict[str, Any] | None = None
        api_breakdown: dict[str, Any] | None = None
        if net_session is not None:
            net_meta = net_session.as_dict()
            if self._capture_only:
                # 不伪称用户选择了弱网档位：profile 留空，只标 captureOnly
                net_meta["profile"] = None
                net_meta["captureOnly"] = True
            if net_session.effective:
                net_aggregates = netprof_module.conn_duration_rows(net_session.log_summary)
                net_meta["connSamples"] = len(net_session.log_summary.conn_durations_ms)
            elif net_session.applied:
                net_meta["connSamples"] = 0
            # 接口级指标（ticket 18）：只有解密档且信任探测成功才有值。
            # 与连接级指标分开入库、报告分栏——两套口径不混算
            if self._net_profiler is not None and net_session.api_effective:
                api_aggregates = self._net_profiler.api_aggregates()
                api_breakdown = self._net_profiler.api_breakdown()
                net_meta["apiSamples"] = len(net_session.log_summary.api_records)
            elif net_session.tier == netprof_module.TIER_DECRYPT:
                net_meta["apiSamples"] = 0
        merged_aggregates = (
            aggregates
            + supplement_aggregates
            + jank_aggregates
            + battery_aggregates
            + stability_aggregates
            + frame_aggregates
            + page_aggregates
            + net_aggregates
            + api_aggregates
        )
        # 启动编排结论（ticket 12）：ms 为单样本指标（聚合字段填单值），
        # 双路对照与失败明细随事件/meta 如实入库
        startup_result = self.startup
        startup_aggregates: list[dict[str, Any]] = []
        startup_meta: dict[str, Any] | None = None
        if startup_result is not None:
            key = f"app_{startup_result.mode}_start_ms"
            startup_meta = {
                "mode": startup_result.mode,
                "metricKey": key,
                "ms": startup_result.ms,
                "msSource": startup_result.ms_source,
                "launchState": startup_result.launch_state,
                "waitTimeMs": startup_result.wait_time_ms,
                "thisTimeMs": startup_result.this_time_ms,
                "displayedMs": startup_result.displayed_ms,
                "deviationMs": (
                    round(startup_result.displayed_ms - startup_result.ms, 3)
                    if startup_result.displayed_ms is not None
                    and startup_result.ms is not None
                    else None
                ),
                "fullyDrawnMs": startup_result.fully_drawn_ms,
                "component": startup_result.component,
                "status": startup_result.status,
                "error": startup_result.error,
                "elapsedS": (
                    round(startup_result.elapsed_s, 3)
                    if startup_result.elapsed_s is not None
                    else None
                ),
                "ts": startup_result.ts,
            }
            if startup_result.ms is not None:
                startup_aggregates.append(
                    metrics_module.aggregate_row(key, [startup_result.ms])
                )
        merged_aggregates += startup_aggregates
        metrics_summary = report_module.summarize_aggregates(merged_aggregates)
        # 采了 Battery 却积不出耗电量（无电流列/样本不足）：如实 not_tested；
        # 充电降级在下方 mark_not_tested 统一覆盖（battery_* 前缀）
        if "Battery" in self.items and not battery_aggregates:
            metrics_summary[battery_module.METRIC_KEY] = {
                "notTested": True,
                "notTestedReason": (
                    "产物中无可用实时电流时序（未采到电流列，或样本 <2/有效时长为 0），"
                    "无法积分耗电量"
                ),
            }
        # 监听不可用（启动失败/停止异常）：稳定性计数如实 not_tested，不伪造 0
        if stability_counts is None:
            reason = "crash/ANR 监听不可用（启动失败或停止异常），计数缺失而非零事件"
            if self._watch_warnings:
                reason += f"：{self._watch_warnings[0].get('reason')}"
            for key in (logwatch_module.METRIC_CRASH_COUNT, logwatch_module.METRIC_ANR_COUNT):
                metrics_summary[key] = {"notTested": True, "notTestedReason": reason}
        # 充电降级（A1/§6.2）：巡检结论含 Battery/Temperature 降级项时，
        # 对应指标标注 not_tested（附原因），其余指标照常
        readiness = kit.last_readiness
        if readiness is not None:
            metrics_module.mark_not_tested(
                metrics_summary, getattr(readiness, "degraded_items", ())
            )
        # 弱网未生效（无 mitmproxy / 代理侧零连接）时如实 not_tested：给出原因，
        # 不留空白让人误以为"没测"等于"没做"，也不硬造 0 值
        if net_meta is not None and net_session is not None and not net_session.effective:
            metrics_summary[netprof_module.METRIC_CONN_DURATION] = {
                "notTested": True,
                "notTestedReason": net_session.not_tested_reason,
            }
            if net_session.hint:
                metrics_summary[netprof_module.METRIC_CONN_DURATION]["hint"] = (
                    net_session.hint
                )
        # 接口级指标不可用（直通档 / App 不信任代理 CA / 未观察到握手）时同样
        # 如实 not_tested：四个 key 一起标，原因写清并给出可执行的下一步。
        # 绝不因为"拿不到"就留空，让人误以为接口没问题
        if (
            net_meta is not None
            and net_session is not None
            and not net_session.api_effective
        ):
            for key in netprof_module.API_METRIC_KEYS:
                metrics_summary[key] = {
                    "notTested": True,
                    "notTestedReason": net_session.api_not_tested_reason,
                }
            if net_session.tier == netprof_module.TIER_DECRYPT:
                metrics_summary[netprof_module.METRIC_API_DURATION]["hint"] = (
                    netprof_module.TRUST_HINT
                )

        # 整页耗时不可用（未打页面 / 未开逐帧 / 无帧锚点 / 全部页面超时）时
        # 如实 not_tested：写明是哪一页、哪种原因，不用空值让人以为"没测"
        if page_meta is not None:
            if not page_aggregates:
                metrics_summary[pageflow_module.METRIC_KEY] = {
                    "notTested": True,
                    "notTestedReason": pageflow_module.not_tested_reason(
                        page_results,
                        frames_enabled=frame_result is not None,
                        page_count=len(page_marks),
                    ),
                }

        meta = {
            "runId": self._run_id,
            "target": self.target,
            "items": self.items,
            "serial": kit.serial,
            "deviceProfile": kit.device_profile,
            "hostRunId": self._host_run_id,
            "startedAt": record.started_at,
            "stoppedAt": record.stopped_at,
            "durationS": round(record.duration_s, 3),
            "soloSessionId": record.session_id,
            "marks": record.marks_as_list(),
            "status": "stopped",
            "integrity": integrity,
            "supplement": supplement_info,
            "frames": frame_meta,
            "pages": page_meta,
            "segments": segments_meta,
            "network": net_meta,
            "startup": startup_meta,
            "logwatch": (
                {
                    "enabled": True,
                    "crashCount": stability_counts["crash"],
                    "anrCount": stability_counts["anr"],
                    "unattributedCount": stability_counts["unattributed"],
                }
                if stability_counts is not None
                else {"enabled": False}
            ),
            "jank": (
                {"thresholdsMs": dict(self._jank_thresholds_ms)}
                if self._jank_thresholds_ms is not None
                else None
            ),
        }
        collector.write_meta(self._run_dir, meta)

        report_data = report_module.build_report(
            meta=meta,
            record={
                "sessionId": record.session_id,
                "marks": record.marks_as_list(),
            },
            artifacts=[str(path) for path in artifact_files],
            metrics_summary=metrics_summary,
            integrity=integrity,
            series=report_module.series_from_artifacts(self._artifacts_dir),
            # events 先置空，事件入库后在落盘前回填（见下方）
            events=[],
            jank_thresholds_ms=self._jank_thresholds_ms,
            frames=frame_meta,
            pages=page_meta,
            network=net_meta,
            api=api_breakdown,
            segments=segments_meta,
            # GPU 双源（ticket 16）：数据源与降级链随报告落盘，报告据此标注口径
            gpu=(
                {
                    "enabled": True,
                    "gpuSource": supplement_info.get("gpuSource"),
                    "degraded": [
                        item
                        for item in (supplement_info.get("degraded") or [])
                        if item.get("key") in ("gpu_util_pct", "gpu_mem_mb")
                    ],
                }
                if supplement_info.get("enabled")
                else None
            ),
        )

        store = kit.store
        store.record_session(
            {
                "run_id": self._run_id,
                "solo_session_id": record.session_id,
                "serial": kit.serial,
                "device_profile": kit.device_profile,
                # 网络档位（工单 20）：本 run 用了哪个档位（名+参数），与是否
                # 生效无关——"跑了但没生效"也是该档位下的 run。仅抓包时
                # （captureOnly）不写档位，保持趋势/基线的可比性维度不变
                "net_profile": (
                    None
                    if net_session is None or self._capture_only
                    else net_session.profile
                ),
                "target": self.target,
                "items": self.items,
                "started_at": record.started_at,
                "stopped_at": record.stopped_at,
                "duration_s": record.duration_s,
                "host_run_id": self._host_run_id,
                "status": "stopped",
                "run_dir": str(self._run_dir),
            }
        )
        store.record_metrics(self._run_id, merged_aggregates)
        run_artifacts = [str(self._artifacts_dir), str(self._run_dir)]
        har_detail = (net_meta or {}).get("har") or {}
        if har_detail.get("path"):
            run_artifacts.append(str(har_detail["path"]))
        store.record_run_artifacts(self._run_id, run_artifacts)
        for degraded in supplement_info.get("degraded", []):
            detail = {
                "key": degraded["key"],
                "reason": degraded["reason"],
                "rounds": supplement_info.get("rounds"),
                "errors": supplement_info.get("errors"),
            }
            # 降级链逐级原因（工单 16）：区分"这台机器没这个源"与"有但这次读失败"
            if degraded.get("stages"):
                detail["stages"] = degraded["stages"]
            store.record_event(
                self._run_id,
                kind="supplement_degraded",
                detail=detail,
            )
        # 逐帧采集降级（ticket 15）：零帧/全轮失败时如实记事件，不产出 0 值指标
        if frame_meta is not None and not frame_aggregates:
            if frame_result.errors and frame_result.errors == frame_result.rounds:
                reason = "adb_command_failed"
            elif not frame_result.samples:
                reason = "no_frames_rendered"
            else:
                reason = "no_completed_frames"
            store.record_event(
                self._run_id,
                kind="frames_degraded",
                detail={
                    "reason": reason,
                    "rounds": frame_result.rounds,
                    "errors": frame_result.errors,
                    "resetOk": frame_result.reset_ok,
                },
            )
        # 整页耗时事件（ticket 19）：每页一条，ts 取页面起点的墙钟以便与
        # crash/ANR 等旁路事件对齐；detail 含稳定点、帧数与不可判定原因
        for result in page_results:
            store.record_event(
                self._run_id,
                kind="page_load",
                detail={**result.as_dict(), "quietGapMs": pageflow_module.QUIET_GAP_MS},
            )
        # 打了页面标却算不出结论（没开逐帧 / 取不到帧锚点）：如实记降级，
        # 否则报告里只会看到"没有 page_load_ms"，看不出是漏测还是不可判定
        if page_meta is not None and not page_results:
            store.record_event(
                self._run_id,
                kind="page_load_degraded",
                detail={
                    "reason": page_meta.get("clockOffsetSource"),
                    "clockAnchorCount": page_meta.get("clockAnchorCount"),
                    "pages": [mark.label for mark in page_marks],
                },
            )
        # 网络剖面事件（ticket 17）：生效与否、代理侧证据、恢复结果一并入库。
        # 未生效用 net_profile_degraded，生效用 net_profile —— 两者都记，
        # 便于事后区分"没跑弱网"与"跑了但没抓到流量"
        if net_meta is not None:
            store.record_event(
                self._run_id,
                kind=(
                    "net_profile" if net_session.effective else "net_profile_degraded"
                ),
                detail={
                    **net_meta,
                    "connSamples": net_meta.get("connSamples", 0),
                },
            )
        # 解密档信任探测（ticket 18）：单独一条事件，便于不翻 meta 就能看出
        # "这次为什么没有接口级数据"。成功记 decrypt_available，失败记
        # decrypt_unavailable（含证书错误原文与可执行的下一步）
        if net_meta is not None and net_session.tier == netprof_module.TIER_DECRYPT:
            store.record_event(
                self._run_id,
                kind=(
                    "net_profile_decrypt_available"
                    if net_session.api_effective
                    else "net_profile_decrypt_unavailable"
                ),
                detail={
                    "trust": net_session.trust,
                    "trustError": net_session.trust_error,
                    "reason": net_session.api_not_tested_reason,
                    "hint": netprof_module.TRUST_HINT,
                    "apiSamples": net_meta.get("apiSamples", 0),
                },
            )
        # APP 抓包事件（仅显式开启时）：HAR 摘要随事件入库，便于不翻 meta 就能
        # 看出状态、条目数与降级原因；默认关闭时零新增事件
        if self._capture.enabled and net_meta is not None:
            har_detail = net_meta.get("har")
            if har_detail is not None:
                store.record_event(
                    self._run_id, kind="capture_har", detail=dict(har_detail)
                )
        # crash/ANR 事件入统一时间轴（ts 已由 logwatch 用 keeper 偏移换算）
        for event in watch_events or []:
            store.record_event(
                self._run_id, kind=event["kind"], detail=event["detail"], ts=event["ts"]
            )
        for warning in self._watch_warnings:
            store.record_event(self._run_id, kind="logwatch_warning", detail=dict(warning))
        # 启动期组件失败（P1-07）：补采/逐帧起不来如实入事件，采集闭环照常
        for warning in self._setup_warnings:
            store.record_event(self._run_id, kind="setup_warning", detail=dict(warning))
        # keeper 巡检事件入统一时间轴（A2）：clock_offset/accessibility_needs_attention/
        # tcpip_heal/foreground 等以现有 kind 关联本 run 入库，随报告返回
        readiness = kit.last_readiness
        if readiness is not None:
            for event in getattr(readiness, "events", ()) or ():
                store.record_event(
                    self._run_id,
                    kind=event["kind"],
                    detail=event.get("detail", {}),
                    ts=event.get("ts"),
                )
        # 前台守卫事件（Q16 专项证据）：start/stop 后的漂移与还原记录
        for event in self.foreground_events:
            store.record_event(self._run_id, kind="foreground", detail=dict(event))
        # 启动完成时刻入统一时间轴（ticket 12）：ts 为启动完成时的墙钟，
        # detail 含 mode/ms/双路对照（elapsedS 为会话内相对秒）
        if startup_meta is not None:
            store.record_event(
                self._run_id, kind="startup", detail=startup_meta, ts=startup_result.ts
            )
        if integrity_report is not None and not integrity_report.ok:
            reason = (
                "row_count_probe_failed" if integrity_report.probe_error else "row_count_mismatch"
            )
            store.record_event(
                self._run_id,
                kind="integrity_warning",
                detail={
                    "reason": reason,
                    "deviceDir": remote_dir,
                    "deviceDirKept": not device_removed,
                    "mismatches": integrity_report.mismatches,
                    "probeError": integrity_report.probe_error,
                },
            )
            logger.warning(
                "run %s pull 完整性异常（%s），设备端目录保留: %s",
                self._run_id,
                reason,
                remote_dir,
            )

        # 本地数据保留（可配置）：仅清理本组件 run 目录，失败不阻断采集闭环
        try:
            collector.enforce_retention(
                kit.runs_dir,
                store,
                keep_runs=kit.keep_runs,
                keep_days=kit.keep_days,
            )
        except Exception:  # noqa: BLE001 - 清理失败只告警
            logger.exception("本地保留策略清理失败")

        # 报告最后落盘：events 已入库，随 run 数据返回供报告时间轴渲染
        report_data["events"] = store.fetch_events(self._run_id)
        report_module.write_report(self._run_dir, report_data)
        report_module.write_html(self._run_dir, report_data)
        self.report = report_data
        return report_data


class PerfKit:
    """组件门面：宿主与 CLI 的统一入口。

    adb/serial 未传时走默认解析；backend 未传时用 Harness 子进程后端。
    clock/sleep 可注入，用于无真实等待的测试。
    """

    def __init__(
        self,
        *,
        adb_path: str | None = None,
        serial: str | None = None,
        repo_root: str | Path | None = None,
        runs_dir: str | Path | None = None,
        backend: CollectBackend | None = None,
        store: PerfStore | None = None,
        db_path: str | Path | None = None,
        adb_runner: Any = None,
        keep_runs: int = DEFAULT_KEEP_RUNS,
        keep_days: float = DEFAULT_KEEP_DAYS,
        gate: DeviceGate | None = None,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
        device_call: Callable[..., Any] | None = None,
        doctor_fn: Callable[[], Any] | None = None,
        dialog_probe: Callable[[], Any] | None = None,
        device_profile: str | None = None,
        logwatch_factory: Callable[..., Any] | None = None,
        foreground_restore: bool = True,
        dialog_dismiss: Callable[[], dict[str, Any]] | None = None,
    ):
        self.adb_path = resolve_adb(adb_path)
        # serial 允许 None：仅限不触设备的用途（judge/trend 等只读门面，B4）；
        # 触设备入口（ensure_ready/collect）在使用时校验
        self.serial = serial
        self._repo_root = Path(repo_root) if repo_root is not None else default_repo_root()
        self.runs_dir = Path(runs_dir) if runs_dir is not None else self._repo_root / "runs"
        self.db_path = db_path
        self._backend = backend
        self._store = store
        self._adb_runner = adb_runner
        self.keep_runs = keep_runs
        self.keep_days = keep_days
        self._gate = gate
        self._clock = clock
        self._sleep = sleep
        self._device_call = device_call
        self._doctor_fn = doctor_fn
        self._dialog_probe = dialog_probe
        self.device_profile = device_profile
        self._logwatch_factory = logwatch_factory
        self.foreground_restore = foreground_restore
        # 权限弹窗代点探针（A4，默认关）：dialog.make_dialog_dismiss_probe 构造，
        # 仅宿主显式传入才挂上 ensure_ready 巡检
        self._dialog_dismiss = dialog_dismiss
        self._keeper: Keeper | None = None
        self.last_readiness: ReadinessReport | None = None
        # 统一设备命令通道（B3）：_shell/对时兜底/补采轮询共用一条优先级链
        self._channel = self._build_device_channel()

    def _build_device_channel(self) -> Callable[..., Any]:
        """设备命令通道唯一优先级链：注入 runner > 注入 device_call > 默认。"""
        if self._adb_runner is not None:
            adb_path = str(self.adb_path)
            runner = self._adb_runner

            def via_runner(args: list[str], timeout_s: float = 15.0) -> Any:
                return runner([adb_path, *args], timeout_s)

            return via_runner
        if self._device_call is not None:
            return self._device_call
        return supplement_module.default_call_device(str(self.adb_path))

    @property
    def store(self) -> PerfStore:
        """组件的 SQLite 存储：注入优先，缺省 <repo>/data/mobile_perf.db。"""
        if self._store is None:
            self._store = PerfStore(self.db_path or self._repo_root / "data" / "mobile_perf.db")
        return self._store

    @property
    def backend(self) -> CollectBackend:
        if self._backend is None:
            self._backend = HarnessBackend(
                str(self.adb_path), self.serial, repo_root=self._repo_root
            )
        return self._backend

    @property
    def gate(self) -> DeviceGate:
        """设备准入：宿主可注入；缺省按 moblie-auto 锁文件协议对等参与。"""
        if self._gate is None:
            self._gate = FileLockGate()
        return self._gate

    def _borrowed(self, purpose: str, action: Callable[[], Any]) -> Any:
        """在短事务借用窗口内执行一个设备命令（ADR-0001：完成即还）。"""
        with self.gate.borrow(self.serial, purpose=purpose):
            return action()

    def _shell(self, args: list[str], timeout_s: float = 15.0) -> Any:
        """发起一次 adb shell 命令：走统一设备通道（runner > device_call > 默认）。"""
        return self._channel(args, timeout_s)

    def _read_foreground_state(self) -> dict[str, Any] | None:
        """短事务读取前台状态（包名 + 组件）；读不到或命令失败返回 None。"""
        try:
            result = self._borrowed(
                "mobile_perf.foreground",
                lambda: self._shell(
                    ["-s", self.serial, "shell", "dumpsys", "activity", "activities"]
                ),
            )
        except Exception:  # noqa: BLE001 - 读不到前台就放弃守卫，不阻断采集
            return None
        stdout = getattr(result, "stdout", "") or ""
        package = parse_foreground_package(stdout)
        if not package:
            return None
        return {"package": package, "component": parse_foreground_component(stdout)}

    def _restore_foreground(self, state: dict[str, Any]) -> str:
        """把前台还原为采集前状态；返回还原途径（component/monkey）。"""
        if state.get("component"):
            args = ["-s", self.serial, "shell", "am", "start", "-n", state["component"]]
            via = "component"
        else:
            args = [
                "-s",
                self.serial,
                "shell",
                "monkey",
                "-p",
                state["package"],
                "-c",
                "android.intent.category.LAUNCHER",
                "1",
            ]
            via = "monkey"
        self._borrowed("mobile_perf.foreground", lambda: self._shell(args))
        return via

    def _guard_foreground(self, scope: CollectScope, *, phase: str) -> None:
        """前台守卫：phase 时刻检测前台漂移，漂移即还原为采集前状态。"""
        scope.foreground_events.extend(
            self._guard_foreground_events(scope.foreground_before, phase=phase)
        )

    def _guard_foreground_events(
        self, before: dict[str, Any] | None, *, phase: str
    ) -> list[dict[str, Any]]:
        """守卫核心：返回本 phase 产生的前台事件明细（无漂移返回空）。

        守卫失败（读取/还原异常）只记事件，绝不阻断采集闭环（Q16：如实
        记录而非掩盖）。
        """
        if not self.foreground_restore or before is None:
            return []
        before_pkg = before["package"]
        try:
            state = self._read_foreground_state()
            observed = state["package"] if state else None
            if observed == before_pkg:
                return []
            via = self._restore_foreground(before)
            return [
                {
                    "phase": phase,
                    "before": before_pkg,
                    "observed": observed,
                    "restored": True,
                    "restoreVia": via,
                }
            ]
        except Exception as exc:  # noqa: BLE001 - 守卫失败不阻断采集
            logger.warning("前台守卫（%s）失败: %s", phase, exc)
            return [
                {
                    "phase": phase,
                    "before": before_pkg,
                    "observed": None,
                    "restored": False,
                    "error": str(exc),
                }
            ]

    def ensure_ready(self) -> ReadinessReport:
        """巡检自愈（幂等可重入）：doctor + tcpip 自愈 + 无障碍/充电/前台/时钟检查。

        所有巡检动作各为短事务借用（复用 _borrowed），完成即还、不持设备权。
        返回的 ReadinessReport 含 degraded_items（充电时 Battery/温度降级）与
        needs_attention（无障碍假开启），供编排层降级与告警；事件随报告返回，
        入库由持有 store 的编排层完成。
        """
        if not self.serial:
            raise ValueError("必须提供设备 serial（显式参数或 CLI/env 解析）")
        if self._keeper is None:
            from .keeper import default_call_device, default_dialog_probe, default_run_doctor

            raw_call = self._device_call or default_call_device(str(self.adb_path))
            raw_doctor = self._doctor_fn or default_run_doctor(
                str(self.adb_path), self.serial, repo_root=str(self._repo_root)
            )
            def borrowed_call(args, timeout_s=15.0):
                return self._borrowed(
                    KEEPER_BORROW_PURPOSE, lambda: raw_call(args, timeout_s)
                )
            self._keeper = Keeper(
                adb_path=str(self.adb_path),
                serial=self.serial,
                call_device=borrowed_call,
                run_doctor=lambda: self._borrowed(KEEPER_BORROW_PURPOSE, raw_doctor),
                # 未注入时默认接真实弹窗开关探针：forward 与其他巡检动作一样走
                # 短事务借用（ADR-0001），HTTP 读回在本机侧完成
                dialog_probe=self._dialog_probe or default_dialog_probe(
                    borrowed_call, self.serial
                ),
            )
        # 前台守卫（Q16）：doctor 子命令经 HarnessSession 启动 SoloPi 控制面，
        # 且本机 dumpsys window 报 mCurrentFocus=null 时 Harness 的
        # preserve_foreground 拿不到还原目标——巡检完成后由本组件还原前台，
        # 事件随报告返回（与 keeper 事件同形，入库由编排层完成）
        before = self._read_foreground_state() if self.foreground_restore else None
        report = self._keeper.run()
        if before is not None:
            events = self._guard_foreground_events(before, phase="after_ready")
            if events:
                report = dataclasses.replace(
                    report,
                    events=tuple(report.events)
                    + tuple(
                        {
                            "kind": "foreground",
                            "ts": datetime.now().astimezone().isoformat(timespec="seconds"),
                            "detail": event,
                        }
                        for event in events
                    ),
                )
        report = self._run_dialog_dismiss(report)
        self.last_readiness = report
        self._record_device_status(report)
        return report

    def _run_dialog_dismiss(self, report: ReadinessReport) -> ReadinessReport:
        """权限弹窗代点探针（A4，默认关）：显式传入 dialog_dismiss 才挂上巡检。

        实际点按（或探针异常）才记 dialog_dismiss 事件供判读；失败不阻断巡检。
        """
        if self._dialog_dismiss is None:
            return report
        try:
            verdict = self._dialog_dismiss()
        except Exception as exc:  # noqa: BLE001 - 降级备选失败只记事件
            logger.warning("dialog_dismiss 探针异常: %s", exc)
            verdict = {"enabled": True, "present": None, "tapped": False, "error": str(exc)}
        event = {
            "kind": "dialog_dismiss",
            "ts": datetime.now().astimezone().isoformat(timespec="seconds"),
            "detail": verdict,
        }
        return dataclasses.replace(
            report,
            checks=tuple(report.checks) + (CheckResult("dialog_dismiss", "ok", verdict),),
            events=tuple(report.events) + (event,),
        )

    def _record_device_status(self, report: ReadinessReport) -> None:
        """巡检结论落到 devices 表（§5）：needs_attention 如实入库，不粉饰。"""
        if report.needs_attention:
            status = "needs_attention"
        elif report.ok:
            status = "online"
        else:
            status = "offline"
        self.store.upsert_device(
            self.serial,
            status=status,
            device_profile=self.device_profile,
            health=report.as_dict(),
        )

    def trend(
        self,
        pkg: str,
        metric: str,
        profile: str | None = None,
        net_profile: str | None = None,
    ) -> dict[str, Any]:
        """跨 run 的指标趋势对比（Q6：跨设备档案/网络档位默认拒绝）。

        返回按时间升序的每 run 聚合对比（median/min/mean/max/p90/sampleCount）。
        profile / net_profile 未传且目标包的 run 跨多个对应档位时拒绝
        （ProfileMismatchError）；显式传参覆盖：只保留该档位的 run，其余被排除
        时标记 profileMismatch / netProfileMismatch=True（口径不一致）。
        device_profile / net_profile 未记录的 run 归为 None 档参与判断。
        """
        spec = metrics_module.METRICS.get(metric)
        if spec is None:
            valid = ", ".join(sorted(metrics_module.METRICS))
            raise TrendError(f"未知指标 {metric!r}，可选 canonical key: {valid}")

        sessions = self.store.fetch_sessions(target=pkg, limit=TREND_MAX_RUNS)
        if not sessions:
            raise TrendError(f"包 {pkg} 没有已入库的 run，无法计算趋势")

        chosen, profile_mismatch = _resolve_profile(pkg, sessions, profile)
        chosen, net_mismatch = _resolve_profile(
            pkg,
            chosen,
            net_profile,
            getter=_net_tier_of,
            label="网络档位",
            argname="net_profile",
        )

        runs: list[dict[str, Any]] = []
        for session in reversed(chosen):  # started_at DESC 入库 → 反转为升序
            for row in self.store.fetch_metrics(session["run_id"]):
                if row["metric_key"] != metric:
                    continue
                runs.append(
                    {
                        "runId": session["run_id"],
                        "startedAt": session.get("started_at"),
                        "durationS": session.get("duration_s"),
                        "serial": session.get("serial"),
                        "deviceProfile": session.get("device_profile"),
                        "netProfile": _net_tier_of(session),
                        "min": row["min"],
                        "median": row["median"],
                        "mean": row["mean"],
                        "max": row["max"],
                        "p90": row["p90"],
                        "sampleCount": row["sample_count"],
                    }
                )
                break
        if not runs:
            raise TrendError(f"包 {pkg} 的 run 中没有指标 {metric} 的聚合数据")

        return {
            "pkg": pkg,
            "metric": metric,
            "unit": spec.unit,
            "labelZh": spec.label_zh,
            "labelEn": spec.label_en,
            "profile": profile if profile is not None else chosen[0].get("device_profile"),
            "profileMismatch": profile_mismatch,
            "netProfile": (
                net_profile if net_profile is not None else _net_tier_of(chosen[0])
            ),
            "netProfileMismatch": net_mismatch,
            "runs": runs,
        }

    def leak_trend(
        self,
        pkg: str,
        profile: str | None = None,
        net_profile: str | None = None,
        *,
        min_runs: int = leak_module.DEFAULT_MIN_RUNS,
        slope_threshold: float | None = None,
        level: str = "fail",
    ) -> dict[str, Any]:
        """内存泄漏趋势（ticket 13）：同口径历史 run 的 median 随墙钟时间回归。

        返回每 run 的 median/durationS/startedAt 序列 + OLS 斜率
        （mem_pss_slope_mb_per_day）+ 置信度标记。跨设备档案与跨网络档位语义
        均与 trend 一致（_resolve_profile）：默认拒绝，显式传参覆盖并标记
        profileMismatch / netProfileMismatch。slope_threshold 传入时附宿主
        阈值的三态结论（verdict）；样本不足时斜率置 None 并如实给出
        insufficient。
        """
        slope_spec = metrics_module.METRICS[leak_module.SLOPE_METRIC_KEY]
        series = self.store.fetch_metric_series(pkg, leak_module.LEAK_METRIC_KEY)
        if not series:
            raise TrendError(
                f"包 {pkg} 没有指标 {leak_module.LEAK_METRIC_KEY} 的聚合数据，"
                "无法分析泄漏趋势"
            )
        sessions = self.store.fetch_sessions(target=pkg, limit=TREND_MAX_RUNS)
        chosen, profile_mismatch = _resolve_profile(pkg, sessions, profile)
        chosen, net_mismatch = _resolve_profile(
            pkg,
            chosen,
            net_profile,
            getter=_net_tier_of,
            label="网络档位",
            argname="net_profile",
        )
        chosen_ids = {session["run_id"] for session in chosen}
        series = [row for row in series if row["run_id"] in chosen_ids]

        analysis = leak_module.analyze_leak_trend(
            [
                {
                    "runId": row["run_id"],
                    "startedAt": row["started_at"],
                    "durationS": row["duration_s"],
                    "median": row["median"],
                }
                for row in series
            ],
            min_runs=min_runs,
        )
        payload: dict[str, Any] = {
            "pkg": pkg,
            "metric": leak_module.LEAK_METRIC_KEY,
            "slopeMetricKey": leak_module.SLOPE_METRIC_KEY,
            "unit": slope_spec.unit,
            "labelZh": slope_spec.label_zh,
            "labelEn": slope_spec.label_en,
            "profile": profile if profile is not None else chosen[0].get("device_profile"),
            "profileMismatch": profile_mismatch,
            "netProfile": (
                net_profile if net_profile is not None else _net_tier_of(chosen[0])
            ),
            "netProfileMismatch": net_mismatch,
            **analysis.as_dict(),
        }
        if slope_threshold is not None:
            verdict = leak_module.leak_verdict(
                analysis, threshold=slope_threshold, level=level
            )
            payload["verdict"] = verdict.to_dict()
        return payload

    def _measure_clock_offset_s(self) -> float | None:
        """无巡检结论时短事务实测 device-host 时钟偏移（对时兜底，keeper 同口径）。"""
        try:
            result = self._borrowed(
                "mobile_perf.clock",
                lambda: self._channel(
                    ["-s", self.serial, "shell", "date", "+%s"], 10.0
                ),
            )
            device_epoch = supplement_module.parse_device_epoch(result.stdout or "")
        except Exception:  # noqa: BLE001 - 测不到偏移就退回假设已同步
            return None
        return time.time() - device_epoch if device_epoch is not None else None

    def _start_net_profile(
        self,
        profile: netprof_module.NetProfile,
        run_dir: Path,
        mitmdump: str | None,
        port: int,
        tier: str = netprof_module.TIER_PASSTHROUGH,
        capture: CaptureOptions | None = None,
    ) -> netprof_module.NetProfiler:
        """施加网络剖面（采集窗口之前）：代理 → reverse → 系统代理。

        失败不抛错：``NetSession`` 里带着原因，finalize 据此把
        ``net_conn_duration_ms`` 标 not_tested 并落事件。代理日志与 stdout
        落在 run 目录下（artifacts 之外），便于事后核查代理是否真的看到流量。
        ``tier=decrypt`` 时额外产出接口级指标（工单 18）；``capture`` 显式
        开启时再注入 HAR 配置并产出 ``network/app.har``。
        """
        if capture is not None and not capture.enabled:
            capture = None
        profiler = netprof_module.NetProfiler(
            adb_path=str(self.adb_path),
            serial=self.serial,
            mitmdump=mitmdump,
            port=port,
            tier=tier,
            call_device=self._channel,
            capture=capture,
        )
        profiler.start(profile, work_dir=run_dir / "network")
        return profiler

    def _start_frame_poll(
        self,
        enabled: bool,
        interval_s: float,
        target: str,
        elapsed: Callable[[], float] | None = None,
    ) -> frameinfo_module.FramePoller | None:
        """构造并启动逐帧轮询器（紧随 session.start，窗口与采集窗口对齐）。

        与补采轮询同构：独立线程、单次 adb 短事务、不持 gate 设备权。
        reset 失败只记录（窗口起点不可信），轮询照常，结论随 meta 如实标注。
        帧时刻的设备时钟换算不在这里做——轮询器自己记录锚点，stop() 时给出
        偏移估计（``frameinfo.estimate_clock_offset``），见 finalize 的整页耗时段。
        """
        if not enabled:
            return None
        poller = frameinfo_module.FramePoller(
            adb_path=str(self.adb_path),
            serial=self.serial,
            target=target,
            interval_s=interval_s,
            call_device=self._channel,
            elapsed=elapsed or self._clock,
        )
        poller.start()
        return poller

    def _start_supplement(
        self, enabled: bool, interval_s: float, target_pkg: str | None = None
    ) -> supplement_module.SupplementPoller | None:
        """按巡检结论构造并启动补采轮询器（紧随 session.start，起点即会话起点）。

        对时基准：巡检 clock_offset_s 优先；无巡检结论则短事务实测；实测失败
        退回 0（假设已同步，偏差如实留在 meta 供判读）。充电降级
        （degraded_items 含 Temperature）时温度补采跳过。轮询器不持 gate 设备权。
        target_pkg 用于解析应用级显存的 pid（工单 16），缺省则不采该指标。
        """
        if not enabled:
            return None
        readiness = self.last_readiness
        keeper_offset = (
            readiness.clock_offset_s
            if readiness is not None and readiness.clock_offset_s is not None
            else None
        )
        charging = bool(readiness is not None and "Temperature" in readiness.degraded_items)
        if keeper_offset is not None:
            offset, offset_source = keeper_offset, "keeper"
        else:
            measured = self._measure_clock_offset_s()
            offset = measured if measured is not None else 0.0
            offset_source = "measured" if measured is not None else "assumed"
        poller = supplement_module.SupplementPoller(
            adb_path=str(self.adb_path),
            serial=self.serial,
            interval_s=interval_s,
            clock_offset_s=offset,
            collect_temperature=not charging,
            # 应用级显存需要目标包名解析 pid（工单 16）；拿不到包名就不采，
            # 而不是去猜某个进程的显存
            target_pkg=target_pkg,
            call_device=self._channel,
        )
        self._supplement_offset = (offset, offset_source)
        poller.start()
        return poller

    def save_baseline(
        self,
        report: dict[str, Any],
        name: str,
        metric_keys: list[str] | None = None,
    ) -> int:
        """把一个 run 的报告存为命名基线：每指标取 median 入 baselines 表。

        基线绑定报告的 target 与 device_profile（可比性单位）；thresholds 不入库。
        metric_keys 未传时保存报告里全部指标。返回写入行数。
        """
        metrics_summary = report.get("metricsSummary")
        if not metrics_summary:
            raise ValueError("报告缺少 metricsSummary 聚合数据，无法保存基线")
        rows = 0
        for metric_key, entry in sorted(metrics_summary.items()):
            if metric_keys is not None and metric_key not in metric_keys:
                continue
            self.store.record_baseline(
                name=name,
                target_pkg=report.get("target"),
                device_profile=report.get("deviceProfile"),
                metric_key=metric_key,
                value=entry.get("median"),
                source_run_id=report.get("runId"),
            )
            rows += 1
        return rows

    def judge(self, report: dict[str, Any], spec: JudgeSpec) -> Verdict:
        """门禁判定门面：从 store 解析基线（值与绑定档案）后交给纯函数 judge。

        基线不存在或无数据时以空解析结果传入，纯函数按前置不满足判 not_tested；
        宿主持有的 JudgeSpec 不被修改（解析结果经 resolved 副本注入）。

        网络档位（工单 20）不进 JudgeSpec：从 baseline 来源 run 与报告的
        network 段解析后在这里比对，档位不同 → not_tested（口径不可比）。
        """
        rows = self.store.fetch_baseline(spec.baseline)
        profile = next(
            (row.get("device_profile") for row in rows if row.get("device_profile")), None
        )
        # baseline 的网络档位来自其来源 run：基线是哪个档位下测的，就得在
        # 同档位下复测才有可比性。来源 run 查不到（老基线）不参与判断；
        # 来源 run 跨多个档位（含"有 run 但没记档位"这一档）时基线本身口径
        # 含糊，直接 not_tested（不猜该信哪一条）
        baseline_tiers: set[str | None] = set()
        for row in rows:
            run_id = row.get("source_run_id")
            if not run_id:
                continue
            session = self.store.fetch_session(run_id)
            if session is None:
                continue
            baseline_tiers.add(_net_tier_of(session))
        if len(baseline_tiers) > 1:
            shown = ", ".join(sorted(str(item) for item in baseline_tiers))
            return Verdict(
                verdict=judge_module.VERDICT_NOT_TESTED,
                baseline=spec.baseline,
                reason=(
                    f"baseline {spec.baseline!r} 的来源 run 跨多个网络档位（{shown}），"
                    "口径不可比，无法判定"
                ),
            )
        baseline_tier = next(iter(baseline_tiers), None)
        report_tier = _report_net_tier(report)
        if baseline_tier is not None and report_tier != baseline_tier:
            return Verdict(
                verdict=judge_module.VERDICT_NOT_TESTED,
                baseline=spec.baseline,
                reason=(
                    f"网络档位不匹配：baseline {spec.baseline!r} 来源 run 为 "
                    f"{baseline_tier!r}，本次 run 为 {report_tier!r}（口径不可比）"
                ),
            )
        data = {
            row["metric_key"]: {
                "value": row.get("value"),
                "sourceRunId": row.get("source_run_id"),
            }
            for row in rows
        }
        return _judge_report(report, spec.resolved(profile=profile, data=data))

    def compare_overhead(
        self,
        report_on: dict[str, Any],
        report_off: dict[str, Any],
        *,
        metrics: Sequence[str] | None = None,
        threshold_pct: float | None = None,
        statistic: str = "median",
        min_samples: int = overhead_module.DEFAULT_MIN_SAMPLES,
    ) -> dict[str, Any]:
        """采集开销对照门面（纯函数转发，不读库、不连设备）。

        同一场景跑两次（一次开采集 ``report_on``、一次关采集 ``report_off``）后
        逐指标量化差异。阈值归宿主：``threshold_pct`` 不传时只给差值、不判定。
        样本不足 / 任一侧缺该指标 / 任一侧标 not_tested / 关采集侧为 0 →
        ``not_tested``，不静默当成"无差异"。详见 :mod:`mobile_perf.overhead`。
        """
        return overhead_module.compare_overhead(
            report_on,
            report_off,
            metrics=metrics,
            threshold_pct=threshold_pct,
            statistic=statistic,
            min_samples=min_samples,
        ).as_dict()

    def page_segments(
        self,
        report: dict[str, Any],
        labels: Sequence[str] = segments_module.DEFAULT_LABELS,
        *,
        strict: bool = False,
    ) -> dict[str, Any]:
        """页面分段耗时门面（纯函数转发，不读库、不连设备）。

        按 ``labels`` 顺序从报告 ``marks`` 时间轴算相邻标签的时间差。标签缺失 /
        时刻不单调 / 标签重复一律如实 ``not_tested``（``strict=True`` 时改抛
        ``SegmentError``），不静默补零。详见 :mod:`mobile_perf.segments`。
        """
        return segments_module.page_segments_from_report(
            report, labels, strict=strict
        ).as_dict()

    def collect(
        self,
        spec: SessionSpec | None = None,
        *,
        target: Any = _UNSET,
        items: Any = _UNSET,
        host_run_id: Any = _UNSET,
        runs_dir: Any = _UNSET,
        supplement: Any = _UNSET,
        supplement_interval_s: Any = _UNSET,
        start_mode: Any = _UNSET,
        jank_thresholds_ms: dict[str, float] | None = None,
        frame_poll: bool = False,
        frame_interval_s: float = frameinfo_module.DEFAULT_INTERVAL_S,
        net_profile: str | netprof_module.NetProfile | None = None,
        net_overrides: dict[str, float] | None = None,
        net_tier: str | None = None,
        net_mitmdump: str | None = None,
        net_port: int = netprof_module.DEFAULT_PORT,
        capture_har: bool = False,
        capture_options: CaptureOptions | None = None,
        segment_labels: Sequence[str] | None = None,
    ) -> CollectScope:
        """打开交互式采集窗口（设计方案 §6.2）：with 块内 UI 驱动 + mark。

        主形态 ``kit.collect(SessionSpec(...))``；既有 kwargs 形态保留兼容，
        显式 kwargs 优先于 spec 字段。start_mode（ticket 12）：None=不编排，
        cold/warm 在采集窗口内编排启动并计得启动时间指标。退出 with 块即
        finalize（停止 → pull → 校验 → 归档 → 入库 → 报告）；报告同时在
        scope.report 上留存。host_run_id 未传时自动生成。

        net_profile（ticket 17）：档位名（none/4g/3g/weak/custom）或已构造的
        ``NetProfile``；None=不动网络。档位名非法直接抛 ValueError（早失败），
        代理不可用等运行时问题不抛错——如实降级为 not_tested。
        """
        if spec is not None:
            if target is _UNSET:
                target = spec.target
            if items is _UNSET:
                items = spec.items
            if host_run_id is _UNSET:
                host_run_id = spec.host_run_id
            if runs_dir is _UNSET:
                runs_dir = spec.runs_dir
            if supplement is _UNSET:
                supplement = spec.supplement
            if supplement_interval_s is _UNSET:
                supplement_interval_s = spec.supplement_interval_s
            if start_mode is _UNSET:
                start_mode = spec.start_mode
        if not self.serial:
            raise ValueError("必须提供设备 serial（显式参数或 CLI/env 解析）")
        if target is _UNSET or items is _UNSET:
            raise TypeError("collect 需要 SessionSpec 或显式 target=/items= 参数")
        if host_run_id is _UNSET:
            host_run_id = None
        if runs_dir is _UNSET:
            runs_dir = None
        if supplement is _UNSET:
            supplement = True
        if supplement_interval_s is _UNSET:
            supplement_interval_s = supplement_module.DEFAULT_INTERVAL_S
        if start_mode is _UNSET:
            start_mode = None
        elif start_mode is not None and start_mode not in startup_module.STARTUP_MODES:
            raise ValueError(
                f"start_mode 只支持 {', '.join(startup_module.STARTUP_MODES)} 或 None，"
                f"收到 {start_mode!r}"
            )
        resolved_profile = (
            net_profile
            if isinstance(net_profile, netprof_module.NetProfile) or net_profile is None
            else netprof_module.build_profile(net_profile, net_overrides)
        )
        resolved_capture = _resolve_capture_options(capture_har, capture_options)
        if net_tier is None:
            # 未显式指定：抓包需要解密，否则沿用既有直通默认
            net_tier = (
                netprof_module.TIER_DECRYPT
                if resolved_capture.enabled
                else netprof_module.TIER_PASSTHROUGH
            )
        if resolved_capture.enabled and net_tier != netprof_module.TIER_DECRYPT:
            raise ValueError(
                "APP 抓包需要解密档：请显式传 net_tier='decrypt'"
                "（不会自动改显式档位）"
            )
        return CollectScope(
            self,
            target=target,
            items=items,
            host_run_id=host_run_id,
            runs_dir=runs_dir,
            supplement=supplement,
            supplement_interval_s=supplement_interval_s,
            start_mode=start_mode,
            jank_thresholds_ms=jank_thresholds_ms,
            frame_poll=frame_poll,
            frame_interval_s=frame_interval_s,
            net_profile=resolved_profile,
            net_tier=net_tier,
            net_mitmdump=net_mitmdump,
            net_port=net_port,
            capture=resolved_capture,
            segment_labels=segment_labels,
        )

    def run_collect(
        self,
        *,
        target: str,
        items: list[str],
        duration_s: float,
        host_run_id: str | None = None,
        runs_dir: str | Path | None = None,
        supplement: bool = True,
        supplement_interval_s: float = supplement_module.DEFAULT_INTERVAL_S,
        start_mode: str | None = None,
        jank_thresholds_ms: dict[str, float] | None = None,
        frame_poll: bool = False,
        frame_interval_s: float = frameinfo_module.DEFAULT_INTERVAL_S,
        net_profile: str | netprof_module.NetProfile | None = None,
        net_overrides: dict[str, float] | None = None,
        net_tier: str | None = None,
        net_mitmdump: str | None = None,
        net_port: int = netprof_module.DEFAULT_PORT,
        capture_har: bool = False,
        capture_options: CaptureOptions | None = None,
    ) -> dict[str, Any]:
        """一次完整采集闭环：巡检 → 启动 → 计时 → 停止 → pull → 校验 → 落盘 → 入库。

        collect() 的定时收口特例：窗口内 sleep duration_s，由作用域退出统一
        收口。开始前先 ensure_ready（设计方案 §6.2 流水线）：keeper 事件随本
        run 入库，充电降级结论供 metricsSummary 标注与判定使用。
        start_mode（ticket 12）：cold/warm 时启动编排发生在采集窗口内，启动
        时间指标（app_cold_start_ms/app_warm_start_ms）与 startup 事件一并
        入库。
        supplement=True 时（默认）采集期间由 SupplementPoller 旁路补采
        温度/GPU（不持 gate 设备权），stop 后合并入库（source=pc_supplement）
        并进报告 series；充电降级（巡检 degraded_items 含 Temperature）时
        温度补采跳过。
        frame_poll=True（ticket 15）时另起逐帧轮询器（gfxinfo framestats），
        产出逐帧 P50/P90/P99 与超时帧占比；零帧/命令失败如实降级为事件。
        net_profile（ticket 17）在采集窗口前施加弱网、窗口后恢复，产出连接级
        耗时 `net_conn_duration_ms`；代理不可用/未抓到流量如实 not_tested。
        """
        if duration_s <= 0:
            raise ValueError("duration_s 必须为正数")
        self.ensure_ready()
        with self.collect(
            target=target,
            items=items,
            host_run_id=host_run_id,
            runs_dir=runs_dir,
            supplement=supplement,
            supplement_interval_s=supplement_interval_s,
            start_mode=start_mode,
            jank_thresholds_ms=jank_thresholds_ms,
            frame_poll=frame_poll,
            frame_interval_s=frame_interval_s,
            net_profile=net_profile,
            net_overrides=net_overrides,
            net_tier=net_tier,
            net_mitmdump=net_mitmdump,
            net_port=net_port,
            capture_har=capture_har,
            capture_options=capture_options,
        ) as scope:
            self._sleep(duration_s)
        # with 退出已无条件 finalize（幂等），直接用 scope.report，避免双收口
        return scope.report

    def _start_crash_watch(self, target: str, warnings: list[dict[str, Any]]) -> Any | None:
        """采集期间启动 crash/ANR 旁路监听；启动失败只告警，不阻断采集闭环。"""
        offset = self.last_readiness.clock_offset_s if self.last_readiness else None
        factory = self._logwatch_factory
        if factory is None:
            from .logwatch import LogWatch

            def factory(*, packages: list[str], clock_offset_s: float | None) -> Any:
                return LogWatch(
                    adb_path=str(self.adb_path),
                    serial=self.serial,
                    packages=packages,
                    clock_offset_s=clock_offset_s,
                )

        try:
            watcher = factory(packages=[target], clock_offset_s=offset)
            watcher.start()
            return watcher
        except Exception as exc:  # noqa: BLE001 - 监听缺失如实记录为事件
            logger.warning("logwatch 启动失败，crash/ANR 监听缺失: %s", exc)
            warnings.append({"reason": str(exc)})
            return None

    def _stop_crash_watch(self, watcher: Any | None) -> list[dict[str, Any]] | None:
        """停止监听并返回事件；未启动/停止失败返回 None（区别于正常零事件 []）。

        None 与 [] 的区分是稳定性计数（perf-metrics-expansion 03）的判定前提：
        监听不可用 → not_tested；监听正常但零事件 → 0 是有效结论。
        """
        if watcher is None:
            return None
        try:
            return list(watcher.stop())
        except Exception:  # noqa: BLE001 - 停止失败不阻断采集闭环
            logger.exception("logwatch 停止异常")
            return None
