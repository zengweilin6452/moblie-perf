"""P1-06 真机冒烟：SupplementPoller 四场景（正常 / pid_unavailable / pid_ambiguous / 节点不存在）。

用法（仓库根目录）：python .scratch/optimization-20261115/realdevice/poll_smoke.py
设备：749622c9（Xiaomi 2206123SC / Android 14）。不做任何 SoloPi/UI 操作，纯 adb 旁路。
"""
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "src"))

from mobile_perf import supplement as sm  # noqa: E402
from mobile_perf.adb import default_call_device  # noqa: E402

ADB = "adb"
SERIAL = "749622c9"
INTERVAL_S = 0.6
ROUNDS = 4
call = default_call_device(ADB)


def run(label: str, *, target_pkg: str | None, patch: bool = False) -> dict:
    """跑一个场景：ROUNDS 轮轮询，返回样本/降级结论。patch=True 时把内核节点指向不存在路径。"""
    if patch:
        sm.GPUBUSY_PATH = "/sys/nonexistent/gpubusy"
        sm.CPUFREQ_GLOB = "/sys/nonexistent/cpu*/cpufreq/scaling_cur_freq"
    poller = sm.SupplementPoller(
        adb_path=ADB,
        serial=SERIAL,
        interval_s=INTERVAL_S,
        clock_offset_s=0.0,
        target_pkg=target_pkg,
        call_device=call,
    )
    poller.start()
    time.sleep(INTERVAL_S * ROUNDS + 1.5)
    result = poller.stop()
    return {
        "scenario": label,
        "target_pkg": target_pkg,
        "rounds": result.rounds,
        "errors": result.errors,
        "gpu_source": result.gpu_source,
        "sample_count": len(result.samples),
        "last_sample": result.samples[-1] if result.samples else None,
        "values_seen": {
            key: sorted({s.get(key) for s in result.samples if s.get(key) is not None})
            for key in sm.SAMPLE_KEYS
        },
        "degraded": result.degraded,
    }


def main() -> None:
    scenarios = [
        run("normal-trainapp", target_pkg="com.sinosoft.trainapp"),
        run("pid-unavailable", target_pkg="com.not.installed.foo"),
        run("pid-ambiguous", target_pkg="init"),
        run("node-not-exist", target_pkg="com.sinosoft.trainapp", patch=True),
    ]
    out = Path(__file__).resolve().parent / "poll-smoke.json"
    out.write_text(json.dumps(scenarios, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(scenarios, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
