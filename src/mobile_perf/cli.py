"""命令行：mobile-perf doctor / collect / report / trend / leak。

collect 一条命令完成：启动采集 → duration 计时 → 停止 → pull → runs/<runId>/ 落盘。
report 从 runs/ 与 store 组装 HTML+JSON 双产物；trend 输出跨 run 指标对比；
leak 输出内存泄漏趋势（median 随墙钟时间的 OLS 斜率 + 置信度 + 可选宿主阈值结论）。
进度与错误走 stderr，最终报告 JSON 走 stdout（机器可读契约）。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from . import netprof, overhead, segments
from .adb import default_call_device, default_repo_root, first_online_device, resolve_adb
from .gate import GateBusyError
from .har_writer import (
    DEFAULT_BODY_LIMIT_BYTES,
    DEFAULT_MAX_BYTES,
    DEFAULT_MAX_ENTRIES,
    CaptureOptions,
)
from .judge import JudgeSpec
from .kit import CollectError, PerfKit, ProfileMismatchError, TrendError
from .report import RunNotFoundError, assemble_run_report, write_html, write_report
from .store import PerfStore

DEFAULT_ITEMS = "CPU,Memory"  # 不含 FPS：FPS 每次启动弹告知框，无人值守不可用


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="mobile-perf", description="App 性能采集组件（基于 SoloPi 端侧采集）"
    )
    sub = parser.add_subparsers(dest="command", required=True)

    doctor_parser = sub.add_parser(
        "doctor", help="巡检+自愈：doctor/tcpip 自愈/无障碍/充电/前台/时钟"
    )
    doctor_parser.add_argument("--serial", help="设备 serial")
    doctor_parser.add_argument("--adb", help="adb 可执行文件路径（默认走三级解析）")

    collect_parser = sub.add_parser(
        "collect", help="启动采集 → 计时 → 停止 → pull → runs/<runId>/ 落盘"
    )
    collect_parser.add_argument("pkg", help="被测应用包名")
    collect_parser.add_argument(
        "--items",
        default=DEFAULT_ITEMS,
        help=f"逗号分隔采集项（默认 {DEFAULT_ITEMS}；含 FPS 需人工点告知弹窗）",
    )
    collect_parser.add_argument("--duration", type=float, default=180.0, help="采集时长秒数")
    collect_parser.add_argument(
        "--serial", help="设备 serial（默认 env MOBILE_PERF_SERIAL > 唯一在线设备）"
    )
    collect_parser.add_argument("--adb", help="adb 可执行文件路径（默认走三级解析）")
    collect_parser.add_argument("--runs-dir", help="run 产物根目录（默认 <repo>/runs）")
    collect_parser.add_argument("--run-id", help="宿主运行标识（默认自动生成）")
    collect_parser.add_argument(
        "--start-mode",
        choices=("cold", "warm"),
        help=(
            "启动编排（ticket 12）：cold=采集窗口内 force-stop 后拉起（冷启动）；"
            "warm=退后台后再拉起（温启动）。启动发生在 SoloPi 采集窗口内，"
            "启动期资源曲线覆盖启动时刻；不传则不编排启动"
        ),
    )
    collect_parser.add_argument(
        "--jank-threshold",
        help=(
            "卡顿分级阈值（ticket 14）：light:100,heavy:300,severe:700（ms，严格大于"
            "才计数）；不传用组件默认 100/300/700。阈值归宿主、不入库"
        ),
    )
    collect_parser.add_argument(
        "--device-profile",
        help="设备档案（机型+OS 大版本；趋势与基线的可比性单位，默认不记录）",
    )
    collect_parser.add_argument(
        "--frame-poll",
        action="store_true",
        help=(
            "逐帧采集（ticket 15）：采集窗口内轮询 dumpsys gfxinfo framestats，"
            "产出帧耗时 P50/P90/P99 与超时帧占比。与卡顿分级口径不同、不可互算"
        ),
    )
    collect_parser.add_argument(
        "--frame-interval",
        type=float,
        default=None,
        help="逐帧轮询间隔秒（默认 2.0；dumpsys 不触发渲染，间隔过小无收益）",
    )
    collect_parser.add_argument(
        "--net-profile",
        choices=(*netprof.PROFILE_NAMES, None),
        help=(
            "网络档位（ticket 17）：none/4g/3g/weak/custom。采集窗口前施加、结束后"
            "恢复；未指定则不动网络。custom 需配 --net-latency/--net-down/--net-up/"
            "--net-loss 四项"
        ),
    )
    collect_parser.add_argument(
        "--net-tier",
        choices=netprof.TIER_NAMES,
        default=None,
        help=(
            "弱网档位模式（ticket 18）：passthrough=不解密（默认，连接级指标）；"
            "decrypt=解 TLS 拿接口级指标。解密档先探测 App 是否信任代理 CA，"
            "不信任则接口级指标如实 not_tested，不重试。开启 --capture-har 时"
            "未显式指定则默认 decrypt；显式传 passthrough 会早失败"
        ),
    )
    collect_parser.add_argument("--net-latency", type=float, help="自定义延迟 ms")
    collect_parser.add_argument("--net-down", type=float, help="自定义下行 kbps")
    collect_parser.add_argument("--net-up", type=float, help="自定义上行 kbps")
    collect_parser.add_argument("--net-loss", type=float, help="自定义丢包率 %%（0-100）")
    collect_parser.add_argument(
        "--net-mitmdump",
        help="mitmdump 路径（默认 env MOBILE_PERF_MITMDUMP > PATH；需 Python ≥3.12 环境）",
    )
    collect_parser.add_argument(
        "--net-port", type=int, default=netprof.DEFAULT_PORT,
        help=f"本地代理端口（默认 {netprof.DEFAULT_PORT}）",
    )
    collect_parser.add_argument(
        "--capture-har",
        action="store_true",
        help=(
            "APP 抓包（默认关）：采集窗口内经 mitmproxy 把可观察 HTTP 请求/响应"
            "按 HAR 1.2 落到 runs/<runId>/network/app.har，并产出去敏摘要"
        ),
    )
    collect_parser.add_argument(
        "--capture-har-bodies",
        action="store_true",
        help="HAR 写入请求/响应正文（默认只记 size+MIME+sha256；需 --capture-har）",
    )
    # 数值细项默认 None：用于区分"未显式给出"与"显式给了默认值"，
    # 前者允许在未开 --capture-har 时忽略，后者必须报参数错误
    collect_parser.add_argument(
        "--capture-body-limit-bytes",
        type=int,
        default=None,
        help=f"单个正文最大写入字节数（默认 {DEFAULT_BODY_LIMIT_BYTES}）",
    )
    collect_parser.add_argument(
        "--capture-max-entries",
        type=int,
        default=None,
        help=f"HAR 条目上限（默认 {DEFAULT_MAX_ENTRIES}）",
    )
    collect_parser.add_argument(
        "--capture-max-bytes",
        type=int,
        default=None,
        help=f"HAR entries JSONL 字节上限（默认 {DEFAULT_MAX_BYTES}）",
    )
    collect_parser.add_argument(
        "--capture-har-no-redact",
        action="store_true",
        help=(
            "⚠️ 关闭 HAR 脱敏（仅本地排查）：头/Cookie/查询参数写原值；"
            "报告仍不内嵌任何原值。需 --capture-har"
        ),
    )

    netprof_parser = sub.add_parser(
        "netprof", help="弱网环境维护：doctor 检查并清理残留代理/端口转发"
    )
    netprof_sub = netprof_parser.add_subparsers(dest="netprof_command", required=True)
    netprof_doctor = netprof_sub.add_parser(
        "doctor", help="检查并清理上次异常退出遗留的系统代理与 adb reverse"
    )
    netprof_doctor.add_argument("--serial", help="设备 serial")
    netprof_doctor.add_argument("--adb", help="adb 可执行文件路径（默认走三级解析）")
    netprof_doctor.add_argument(
        "--port", type=int, default=netprof.DEFAULT_PORT, help="要清理的代理端口"
    )
    netprof_sub.add_parser(
        "probe", help="探测本机 mitmproxy 是否可用（不可用时给出安装提示）"
    )

    report_parser = sub.add_parser(
        "report", help="从 runs/ 与 store 组装 run 的 HTML+JSON 双产物"
    )
    report_parser.add_argument("run_id", help="run 标识")
    report_parser.add_argument("--runs-dir", help="run 产物根目录（默认 <repo>/runs）")
    report_parser.add_argument("--db", help="SQLite 路径（默认 <repo>/data/mobile_perf.db）")
    report_parser.add_argument(
        "--adb", help="adb 可执行文件路径（默认走三级解析；仅构造 judge 门面用，不连设备）"
    )
    report_parser.add_argument(
        "--baseline",
        help="基线名（提供时对 run 执行门禁判定，结论附进报告与 stdout）",
    )
    report_parser.add_argument(
        "--threshold",
        action="append",
        default=[],
        metavar="METRIC:OP:VALUE:LEVEL",
        help=(
            "门禁阈值（宿主显式传入、不入库），可重复；"
            "OP ∈ lt/le/gt/ge，LEVEL ∈ warn/fail，如 mem_pss_mb:lt:220:fail"
        ),
    )

    trend_parser = sub.add_parser("trend", help="跨 run 的指标趋势对比（Q6 跨档案默认拒绝）")
    trend_parser.add_argument("pkg", help="被测应用包名")
    trend_parser.add_argument("--metric", required=True, help="canonical key（如 mem_pss_mb）")
    trend_parser.add_argument(
        "--profile", help="设备档案（跨档案 run 存在时必须显式指定）"
    )
    trend_parser.add_argument(
        "--net-profile",
        choices=netprof.PROFILE_NAMES,
        help="网络档位（工单 20：跨档位 run 存在时必须显式指定，如 weak）",
    )
    trend_parser.add_argument("--serial", help="设备 serial（趋势只读库，不连设备）")
    trend_parser.add_argument("--adb", help="adb 可执行文件路径（默认走三级解析）")
    trend_parser.add_argument("--db", help="SQLite 路径（默认 <repo>/data/mobile_perf.db）")

    leak_parser = sub.add_parser(
        "leak", help="内存泄漏趋势（同档案历史 run 的 median 斜率，跨档案默认拒绝）"
    )
    leak_parser.add_argument("pkg", help="被测应用包名")
    leak_parser.add_argument(
        "--profile", help="设备档案（跨档案 run 存在时必须显式指定）"
    )
    leak_parser.add_argument(
        "--net-profile",
        choices=netprof.PROFILE_NAMES,
        help="网络档位（工单 20：跨档位 run 存在时必须显式指定，如 weak）",
    )
    leak_parser.add_argument(
        "--min-runs", type=int, default=None, help="回归所需 run 数下限（默认 3）"
    )
    leak_parser.add_argument(
        "--slope-threshold",
        type=float,
        help="宿主斜率阈值（MB/day，超过即不满足）；不传则只输出斜率与置信度",
    )
    leak_parser.add_argument(
        "--level",
        choices=("fail", "warn"),
        default="fail",
        help="阈值不满足时的级别（默认 fail）",
    )
    leak_parser.add_argument("--serial", help="设备 serial（泄漏趋势只读库，不连设备）")
    leak_parser.add_argument("--adb", help="adb 可执行文件路径（默认走三级解析）")
    leak_parser.add_argument("--db", help="SQLite 路径（默认 <repo>/data/mobile_perf.db）")

    overhead_parser = sub.add_parser(
        "overhead",
        help="采集开销对照：开采集 vs 关采集两份报告的逐指标差异（阈值归宿主）",
    )
    overhead_parser.add_argument("on", help="开采集一侧：report.json 路径或 run 标识")
    overhead_parser.add_argument("off", help="关采集一侧：report.json 路径或 run 标识")
    overhead_parser.add_argument(
        "--metric",
        action="append",
        default=[],
        help="待比较的 canonical key，可重复（默认帧耗时/卡顿与 page_load_ms）",
    )
    overhead_parser.add_argument(
        "--threshold-pct",
        type=float,
        default=None,
        help="相对差阈值 %%（宿主显式传入、不入库）；不传只给差值、不判定",
    )
    overhead_parser.add_argument(
        "--statistic",
        choices=overhead.STATISTICS,
        default="median",
        help="比较 metricsSummary 的哪个聚合值（默认 median）",
    )
    overhead_parser.add_argument(
        "--min-samples",
        type=int,
        default=overhead.DEFAULT_MIN_SAMPLES,
        help=f"样本数下限（默认 {overhead.DEFAULT_MIN_SAMPLES}；低于即 not_tested）",
    )
    overhead_parser.add_argument("--runs-dir", help="run 产物根目录（按 run 标识取报告时用）")
    overhead_parser.add_argument("--db", help="SQLite 路径（按 run 标识取报告时用）")

    segments_parser = sub.add_parser(
        "segments", help="页面分段耗时：按标签顺序从 marks 时间轴算相邻标签时间差"
    )
    segments_parser.add_argument("run", help="report.json 路径或 run 标识")
    segments_parser.add_argument(
        "--labels",
        default=",".join(segments.DEFAULT_LABELS),
        help=(
            "逗号分隔的分段标签顺序"
            f"（默认 {','.join(segments.DEFAULT_LABELS)}）"
        ),
    )
    segments_parser.add_argument(
        "--strict",
        action="store_true",
        help="标签缺失/乱序/重复时抛错退出（默认如实输出 not_tested 与原因）",
    )
    segments_parser.add_argument("--runs-dir", help="run 产物根目录（按 run 标识取报告时用）")
    segments_parser.add_argument("--db", help="SQLite 路径（按 run 标识取报告时用）")

    sub.add_parser(
        "serve",
        help="HTTP 服务（设计方案 §6.6：仅预留接口，未实现）",
    )
    return parser


def _resolve_serial(explicit: str | None, adb_path: str) -> str | None:
    if explicit:
        return explicit
    env_serial = os.environ.get("MOBILE_PERF_SERIAL")
    if env_serial:
        return env_serial
    return first_online_device(adb_path)


def _build_kit(kit_factory, **kwargs):
    """kit 构造公共口：测试注入 kit_factory，否则走真实 PerfKit。"""
    if kit_factory is not None:
        return kit_factory(**kwargs)
    return PerfKit(**kwargs)


def _run_doctor(args: argparse.Namespace, kit_factory=None) -> int:
    adb_path = str(resolve_adb(args.adb))
    serial = _resolve_serial(args.serial, adb_path)
    if not serial:
        print("[mobile-perf] 未找到在线设备，请用 --serial 指定", file=sys.stderr)
        return 1
    kit = _build_kit(kit_factory, adb_path=adb_path, serial=serial)
    try:
        report = kit.ensure_ready()
    except GateBusyError as exc:
        print(f"[mobile-perf] 设备忙: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(report.as_dict(), ensure_ascii=False, indent=2))
    return 0 if report.ok else 1


def _run_collect(args: argparse.Namespace, kit_factory) -> int:
    adb_path = str(resolve_adb(args.adb))
    serial = _resolve_serial(args.serial, adb_path)
    if not serial:
        print(
            "[mobile-perf] 无法确定设备 serial：无 --serial、无 MOBILE_PERF_SERIAL，"
            "且当前不是恰好一台设备在线",
            file=sys.stderr,
        )
        return 1

    items = [item.strip() for item in args.items.split(",") if item.strip()]
    if not items:
        print("[mobile-perf] --items 至少需要一个采集项", file=sys.stderr)
        return 1

    try:
        jank_thresholds = _parse_jank_thresholds(args.jank_threshold)
        net_profile, net_overrides = _parse_net_profile(args)
        capture_options = _parse_capture_options(args)
        net_tier = _resolve_net_tier(args.net_tier, capture_options)
    except ValueError as exc:
        print(f"[mobile-perf] collect 参数错误: {exc}", file=sys.stderr)
        return 1

    kit = _build_kit(
        kit_factory,
        adb_path=adb_path,
        serial=serial,
        runs_dir=args.runs_dir,
        device_profile=args.device_profile,
    )

    try:
        report = kit.run_collect(
            target=args.pkg,
            items=items,
            duration_s=args.duration,
            host_run_id=args.run_id,
            runs_dir=args.runs_dir,
            start_mode=args.start_mode,
            jank_thresholds_ms=jank_thresholds,
            frame_poll=args.frame_poll,
            **(
                {"frame_interval_s": args.frame_interval}
                if args.frame_interval is not None
                else {}
            ),
            net_profile=net_profile,
            net_overrides=net_overrides,
            net_mitmdump=args.net_mitmdump,
            net_tier=net_tier,
            net_port=args.net_port,
            **(
                {"capture_har": True, "capture_options": capture_options}
                if capture_options is not None
                else {}
            ),
        )
    except CollectError as exc:
        print(f"[mobile-perf] collect 失败: {exc}", file=sys.stderr)
        return 1
    except GateBusyError as exc:
        print(f"[mobile-perf] 设备忙: {exc}", file=sys.stderr)
        return 1
    except ValueError as exc:
        print(f"[mobile-perf] collect 参数错误: {exc}", file=sys.stderr)
        return 1

    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


def _parse_net_profile(args: argparse.Namespace) -> tuple[str | None, dict[str, float] | None]:
    """把 --net-* 参数解析成档位名与覆盖参数；校验交给 netprof.build_profile。

    只在这里做"该给的有没有给"的检查：给了覆盖参数却没给档位、custom 缺项，
    都在开采集之前失败（错误网络条件跑出来的 run 没有意义）。
    """
    overrides = {
        key: value
        for key, value in (
            ("latency_ms", args.net_latency),
            ("down_kbps", args.net_down),
            ("up_kbps", args.net_up),
            ("loss_pct", args.net_loss),
        )
        if value is not None
    }
    if args.net_profile is None:
        if overrides:
            raise ValueError("给了 --net-latency/--net-down 等参数但未指定 --net-profile")
        return None, None
    if args.net_profile != netprof.CUSTOM_PROFILE and not overrides:
        overrides = None
    netprof.build_profile(args.net_profile, overrides)  # 早失败：非法档位/参数在这里抛
    return args.net_profile, overrides


def _parse_capture_options(args: argparse.Namespace) -> CaptureOptions | None:
    """把 --capture-* 解析成 CaptureOptions；细项未配主开关、限额非法都早失败。"""
    enabled = bool(args.capture_har)
    bodies = bool(args.capture_har_bodies)
    no_redact = bool(args.capture_har_no_redact)
    body_limit = args.capture_body_limit_bytes
    max_entries = args.capture_max_entries
    max_bytes = args.capture_max_bytes
    if not enabled:
        extras = [
            name
            for name, given in (
                ("--capture-har-bodies", bodies),
                ("--capture-har-no-redact", no_redact),
                ("--capture-body-limit-bytes", body_limit is not None),
                ("--capture-max-entries", max_entries is not None),
                ("--capture-max-bytes", max_bytes is not None),
            )
            if given
        ]
        if extras:
            raise ValueError(
                f"{', '.join(extras)} 需要配合 --capture-har 使用"
                "（抓包默认关闭，细项不能单独开启）"
            )
        return None
    return CaptureOptions(
        enabled=True,
        capture_bodies=bodies,
        body_limit_bytes=(
            DEFAULT_BODY_LIMIT_BYTES if body_limit is None else body_limit
        ),
        max_entries=DEFAULT_MAX_ENTRIES if max_entries is None else max_entries,
        max_bytes=DEFAULT_MAX_BYTES if max_bytes is None else max_bytes,
        redact=not no_redact,
    )


def _resolve_net_tier(raw: str | None, capture: CaptureOptions | None) -> str:
    """抓包需要解密档：未显式指定时默认 decrypt；显式非 decrypt 早失败。"""
    if raw is None:
        return netprof.TIER_DECRYPT if capture is not None else netprof.TIER_PASSTHROUGH
    if capture is not None and raw != netprof.TIER_DECRYPT:
        raise ValueError(
            "--capture-har 需要显式 --net-tier decrypt"
            f"（收到 {raw}；不会自动改显式档位）"
        )
    return raw


def _run_netprof(args: argparse.Namespace) -> int:
    """netprof 子命令：doctor（清理残留）/ probe（探测 mitmproxy 可用性）。"""
    if args.netprof_command == "probe":
        availability = netprof.find_mitmproxy()
        print(netprof.dump_json(availability.as_dict()))
        return 0 if availability.available else 1

    adb_path = str(resolve_adb(args.adb))
    serial = _resolve_serial(args.serial, adb_path)
    if not serial:
        print(
            "[mobile-perf] 无法确定设备 serial：无 --serial、无 MOBILE_PERF_SERIAL，"
            "且当前不是恰好一台设备在线",
            file=sys.stderr,
        )
        return 1
    call_device = default_call_device(adb_path)
    report = netprof.doctor(call_device, serial, args.port)
    print(netprof.dump_json(report))
    # 清理后复验不干净 → 非零退出（残留代理会让后续采集悄悄跑在坏网络上）
    return 0 if report["proxyClean"] and report["reverseClean"] else 1


def _parse_jank_thresholds(raw: str | None) -> dict[str, float] | None:
    """解析 ``light:100,heavy:300,severe:700`` 形式的分级阈值（宿主显式传入）。

    未传返回 None（组件默认口径）；格式错误或阈值非法抛 ValueError。
    """
    if raw is None:
        return None
    from . import jank as jank_module

    thresholds: dict[str, float] = {}
    for item in raw.split(","):
        grade, _, value = item.partition(":")
        if not grade or not value:
            raise ValueError(f"分级阈值 {item!r} 格式应为 <grade>:<ms>")
        try:
            thresholds[grade.strip()] = float(value)
        except ValueError:
            raise ValueError(f"分级阈值 {item!r} 的毫秒数不是数字") from None
    try:
        return jank_module.validate_thresholds(thresholds)
    except ValueError as exc:
        raise ValueError(str(exc)) from None


def _parse_thresholds(specs: list[str]) -> dict[str, tuple[str, float, str]]:
    """解析 METRIC:OP:VALUE:LEVEL 形式的 CLI 阈值参数（宿主显式传入）。"""
    thresholds: dict[str, tuple[str, float, str]] = {}
    for raw in specs:
        parts = raw.split(":")
        if len(parts) != 4:
            raise ValueError(f"阈值 {raw!r} 格式应为 METRIC:OP:VALUE:LEVEL")
        metric, op, value, level = parts
        try:
            thresholds[metric] = (op, float(value), level)
        except ValueError:
            raise ValueError(f"阈值 {raw!r} 的 VALUE 不是数字") from None
    return thresholds


def _run_report(args: argparse.Namespace, kit_factory=None) -> int:
    repo_root = default_repo_root()
    db_path = args.db or repo_root / "data" / "mobile_perf.db"
    runs_dir = Path(args.runs_dir or repo_root / "runs")
    store = PerfStore(db_path)
    sessions = store.fetch_sessions(limit=10000)
    session = next((s for s in sessions if s.get("run_id") == args.run_id), None)
    if session is None:
        print(
            f"[mobile-perf] report 失败: store 中没有 run_id={args.run_id} 的会话记录",
            file=sys.stderr,
        )
        return 1
    run_dir = session.get("run_dir") or str(runs_dir / args.run_id)
    report_data = assemble_run_report(args.run_id, runs_dir=runs_dir, store=store)

    verdict_payload = None
    if args.baseline:
        try:
            thresholds = _parse_thresholds(args.threshold)
        except ValueError as exc:
            print(f"[mobile-perf] report 失败: --threshold 参数错误: {exc}", file=sys.stderr)
            return 1
        adb_path = str(resolve_adb(getattr(args, "adb", None)))
        # 只读判定（B4）：serial 取 run 记录即可，未记录时以 None 构造（不触设备）
        kit = _build_kit(
            kit_factory, adb_path=adb_path, db_path=args.db, serial=session.get("serial")
        )
        try:
            spec = JudgeSpec(baseline=args.baseline, thresholds=thresholds)
        except ValueError as exc:
            print(f"[mobile-perf] report 失败: --threshold 参数错误: {exc}", file=sys.stderr)
            return 1
        verdict = kit.judge(report_data, spec)
        verdict_payload = verdict.to_dict()
        report_data["verdict"] = verdict_payload

    json_path = write_report(run_dir, report_data)
    html_path = write_html(run_dir, report_data)
    print(
        json.dumps(
            {
                "runId": args.run_id,
                "runDir": run_dir,
                "reportJson": str(json_path),
                "reportHtml": str(html_path),
                **({"verdict": verdict_payload} if verdict_payload is not None else {}),
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


def _run_trend(args: argparse.Namespace, kit_factory=None) -> int:
    adb_path = str(resolve_adb(args.adb))
    # 只读趋势（B4）：不强制 serial——不探测在线设备，显式传入才注入
    kwargs: dict = {"adb_path": adb_path, "db_path": args.db}
    if args.serial:
        kwargs["serial"] = args.serial
    kit = _build_kit(kit_factory, **kwargs)
    try:
        trend = kit.trend(
            args.pkg, args.metric, profile=args.profile,
            net_profile=args.net_profile,
        )
    except ProfileMismatchError as exc:
        print(f"[mobile-perf] trend 口径不一致: {exc}", file=sys.stderr)
        return 1
    except TrendError as exc:
        print(f"[mobile-perf] trend 失败: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(trend, ensure_ascii=False, indent=2))
    return 0


def _run_leak(args: argparse.Namespace, kit_factory=None) -> int:
    adb_path = str(resolve_adb(args.adb))
    # 只读分析（同 trend）：不强制 serial——不探测在线设备，显式传入才注入
    kwargs: dict = {"adb_path": adb_path, "db_path": args.db}
    if args.serial:
        kwargs["serial"] = args.serial
    kit = _build_kit(kit_factory, **kwargs)
    extra: dict = {}
    if args.min_runs is not None:
        extra["min_runs"] = args.min_runs
    if args.slope_threshold is not None:
        extra["slope_threshold"] = args.slope_threshold
        extra["level"] = args.level
    try:
        leak_trend = kit.leak_trend(
            args.pkg, profile=args.profile, net_profile=args.net_profile, **extra
        )
    except ProfileMismatchError as exc:
        print(f"[mobile-perf] leak 口径不一致: {exc}", file=sys.stderr)
        return 1
    except TrendError as exc:
        print(f"[mobile-perf] leak 失败: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(leak_trend, ensure_ascii=False, indent=2))
    return 0


def _load_report(source: str, runs_dir_arg: str | None, db_arg: str | None) -> dict:
    """取一份报告：既有文件按 report.json 读，否则当 run 标识从 store 重组。"""
    path = Path(source)
    if path.is_file():
        return json.loads(path.read_text(encoding="utf-8"))
    repo_root = default_repo_root()
    store = PerfStore(db_arg or repo_root / "data" / "mobile_perf.db")
    return assemble_run_report(
        source, runs_dir=Path(runs_dir_arg or repo_root / "runs"), store=store
    )


def _run_overhead(args: argparse.Namespace) -> int:
    try:
        report_on = _load_report(args.on, args.runs_dir, args.db)
        report_off = _load_report(args.off, args.runs_dir, args.db)
        result = overhead.compare_overhead(
            report_on,
            report_off,
            metrics=args.metric or None,
            threshold_pct=args.threshold_pct,
            statistic=args.statistic,
            min_samples=args.min_samples,
        ).as_dict()
    except (ValueError, OSError, json.JSONDecodeError, RunNotFoundError) as exc:
        print(f"[mobile-perf] overhead 失败: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


def _run_segments(args: argparse.Namespace) -> int:
    labels = [item.strip() for item in args.labels.split(",") if item.strip()]
    try:
        report_data = _load_report(args.run, args.runs_dir, args.db)
        result = segments.page_segments_from_report(
            report_data, labels, strict=args.strict
        ).as_dict()
    except (ValueError, OSError, json.JSONDecodeError, RunNotFoundError) as exc:
        print(f"[mobile-perf] segments 失败: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


def _run_serve(args: argparse.Namespace, kit_factory=None) -> int:
    """§6.6：serve HTTP 模式仅预留接口不实现（回环 + gate 门控，形态对齐 viewer）。"""
    print("[mobile-perf] serve 为预留接口，未实现（设计方案 §6.6）", file=sys.stderr)
    return 2


def main(argv: list[str] | None = None, *, kit_factory=None) -> int:
    args = build_parser().parse_args(argv)
    if args.command == "doctor":
        return _run_doctor(args, kit_factory)
    if args.command == "collect":
        return _run_collect(args, kit_factory)
    if args.command == "report":
        return _run_report(args, kit_factory)
    if args.command == "trend":
        return _run_trend(args, kit_factory)
    if args.command == "leak":
        return _run_leak(args, kit_factory)
    if args.command == "overhead":
        return _run_overhead(args)
    if args.command == "segments":
        return _run_segments(args)
    if args.command == "serve":
        return _run_serve(args, kit_factory)
    if args.command == "netprof":
        return _run_netprof(args)
    build_parser().error(f"未知命令: {args.command}")
    return 2
