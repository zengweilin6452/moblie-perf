"""采集开销对照（overhead compare）：纯函数、阈值边界、not_tested 与 kit 门面。

口径：开采集/关采集两份报告逐指标算绝对差与相对差；阈值归宿主（不写死、不入库）；
样本不足或任一侧缺指标一律 not_tested，不静默当成"无差异"。全部用例不碰设备。
"""

from __future__ import annotations

import pytest

from mobile_perf import kit as kit_module
from mobile_perf import overhead


def _entry(value: float, samples: int = 50, **extra) -> dict:
    return {
        "unit": "ms",
        "source": "pc_supplement",
        "min": value,
        "median": value,
        "mean": value,
        "max": value,
        "p90": value,
        "sampleCount": samples,
        **extra,
    }


def _report(run_id: str, **metrics) -> dict:
    return {"runId": run_id, "metricsSummary": dict(metrics)}


def _by_metric(result: overhead.OverheadComparison) -> dict:
    return {item.metric: item for item in result.metrics}


# --- 正常路径 -------------------------------------------------------------


def test_within_threshold_reports_both_sides_and_relative_delta():
    on = _report("r-on", app_frame_p90_ms=_entry(10.5))
    off = _report("r-off", app_frame_p90_ms=_entry(10.0))

    result = overhead.compare_overhead(
        on, off, metrics=["app_frame_p90_ms"], threshold_pct=10.0
    )

    item = _by_metric(result)["app_frame_p90_ms"]
    assert item.status == overhead.STATUS_WITHIN_THRESHOLD
    assert item.on_value == pytest.approx(10.5)
    assert item.off_value == pytest.approx(10.0)
    assert item.on_samples == 50 and item.off_samples == 50
    assert item.delta == pytest.approx(0.5)
    assert item.delta_pct == pytest.approx(5.0)
    assert item.threshold_pct == pytest.approx(10.0)
    assert result.status == overhead.STATUS_WITHIN_THRESHOLD
    assert result.on_run_id == "r-on" and result.off_run_id == "r-off"


def test_exceeds_threshold_when_relative_delta_is_over_limit():
    on = _report("r-on", app_frame_p99_ms=_entry(22.0))
    off = _report("r-off", app_frame_p99_ms=_entry(20.0))

    result = overhead.compare_overhead(
        on, off, metrics=["app_frame_p99_ms"], threshold_pct=5.0
    )

    item = _by_metric(result)["app_frame_p99_ms"]
    assert item.status == overhead.STATUS_EXCEEDS_THRESHOLD
    assert item.delta_pct == pytest.approx(10.0)
    assert result.status == overhead.STATUS_EXCEEDS_THRESHOLD
    assert "app_frame_p99_ms" in (result.reason or "")


def test_default_metrics_cover_frame_and_page_load():
    on = _report("r-on")
    off = _report("r-off")

    result = overhead.compare_overhead(on, off)

    assert set(overhead.DEFAULT_METRICS) <= {item.metric for item in result.metrics}
    assert "page_load_ms" in overhead.DEFAULT_METRICS
    assert "app_frame_jank_ratio_pct" in overhead.DEFAULT_METRICS


def test_statistic_selects_which_aggregate_is_compared():
    on = _report("r-on", app_frame_p90_ms=_entry(12.0, p90=30.0))
    off = _report("r-off", app_frame_p90_ms=_entry(10.0, p90=20.0))

    result = overhead.compare_overhead(
        on, off, metrics=["app_frame_p90_ms"], threshold_pct=100.0, statistic="p90"
    )

    item = _by_metric(result)["app_frame_p90_ms"]
    assert item.statistic == "p90"
    assert item.delta == pytest.approx(10.0)
    assert item.delta_pct == pytest.approx(50.0)


def test_negative_delta_is_judged_by_absolute_relative_value():
    """采集让指标变小同样是开销信号：判定用 |Δ%|，方向由调用方看 delta 符号。"""
    on = _report("r-on", app_frame_count=_entry(90))
    off = _report("r-off", app_frame_count=_entry(100))

    result = overhead.compare_overhead(
        on, off, metrics=["app_frame_count"], threshold_pct=5.0
    )

    item = _by_metric(result)["app_frame_count"]
    assert item.delta == pytest.approx(-10.0)
    assert item.delta_pct == pytest.approx(-10.0)
    assert item.status == overhead.STATUS_EXCEEDS_THRESHOLD


# --- 阈值边界 -------------------------------------------------------------


def test_delta_exactly_on_threshold_counts_as_within():
    on = _report("r-on", app_frame_p90_ms=_entry(11.0))
    off = _report("r-off", app_frame_p90_ms=_entry(10.0))

    result = overhead.compare_overhead(
        on, off, metrics=["app_frame_p90_ms"], threshold_pct=10.0
    )

    assert _by_metric(result)["app_frame_p90_ms"].status == (
        overhead.STATUS_WITHIN_THRESHOLD
    )


def test_threshold_zero_makes_any_nonzero_delta_exceed():
    on = _report("r-on", app_frame_p90_ms=_entry(10.001))
    off = _report("r-off", app_frame_p90_ms=_entry(10.0))

    result = overhead.compare_overhead(
        on, off, metrics=["app_frame_p90_ms"], threshold_pct=0.0
    )

    assert _by_metric(result)["app_frame_p90_ms"].status == (
        overhead.STATUS_EXCEEDS_THRESHOLD
    )


def test_no_threshold_gives_delta_but_refuses_to_judge():
    on = _report("r-on", app_frame_p90_ms=_entry(10.0))
    off = _report("r-off", app_frame_p90_ms=_entry(10.0))

    result = overhead.compare_overhead(on, off, metrics=["app_frame_p90_ms"])

    item = _by_metric(result)["app_frame_p90_ms"]
    assert item.status == overhead.STATUS_NOT_TESTED
    assert item.delta == pytest.approx(0.0)
    assert item.delta_pct == pytest.approx(0.0)
    assert "threshold_pct" in (item.reason or "")
    assert result.status == overhead.STATUS_NOT_TESTED


def test_negative_threshold_is_rejected_early():
    with pytest.raises(ValueError, match="threshold_pct"):
        overhead.compare_overhead(_report("a"), _report("b"), threshold_pct=-1.0)


# --- 样本不足 / 缺指标 → not_tested ---------------------------------------


def test_insufficient_samples_on_either_side_is_not_tested():
    on = _report("r-on", app_frame_p90_ms=_entry(10.0, samples=50))
    off = _report("r-off", app_frame_p90_ms=_entry(10.0, samples=3))

    result = overhead.compare_overhead(
        on, off, metrics=["app_frame_p90_ms"], threshold_pct=10.0
    )

    item = _by_metric(result)["app_frame_p90_ms"]
    assert item.status == overhead.STATUS_NOT_TESTED
    assert item.delta is None and item.delta_pct is None
    assert "3" in (item.reason or "") and "关采集" in (item.reason or "")
    assert result.status == overhead.STATUS_NOT_TESTED


def test_sample_floor_is_overridable():
    on = _report("r-on", app_frame_p90_ms=_entry(10.0, samples=3))
    off = _report("r-off", app_frame_p90_ms=_entry(10.0, samples=3))

    result = overhead.compare_overhead(
        on, off, metrics=["app_frame_p90_ms"], threshold_pct=10.0, min_samples=2
    )

    assert _by_metric(result)["app_frame_p90_ms"].status == (
        overhead.STATUS_WITHIN_THRESHOLD
    )


def test_missing_metric_on_one_side_is_not_tested_not_pass():
    on = _report("r-on", app_frame_p90_ms=_entry(10.0))
    off = _report("r-off")  # 关采集侧根本没这个指标

    result = overhead.compare_overhead(
        on, off, metrics=["app_frame_p90_ms"], threshold_pct=10.0
    )

    item = _by_metric(result)["app_frame_p90_ms"]
    assert item.status == overhead.STATUS_NOT_TESTED
    assert "关采集侧报告缺少该指标" in (item.reason or "")
    assert result.status == overhead.STATUS_NOT_TESTED


def test_report_without_metrics_summary_is_not_tested():
    result = overhead.compare_overhead(
        {"runId": "a"}, {"runId": "b"}, metrics=["app_frame_p90_ms"], threshold_pct=5.0
    )

    assert result.status == overhead.STATUS_NOT_TESTED
    assert all(item.status == overhead.STATUS_NOT_TESTED for item in result.metrics)


def test_side_marked_not_tested_is_propagated_with_its_reason():
    on = _report(
        "r-on",
        app_frame_p90_ms={"notTested": True, "notTestedReason": "设备充电中降级"},
    )
    off = _report("r-off", app_frame_p90_ms=_entry(10.0))

    result = overhead.compare_overhead(
        on, off, metrics=["app_frame_p90_ms"], threshold_pct=10.0
    )

    item = _by_metric(result)["app_frame_p90_ms"]
    assert item.status == overhead.STATUS_NOT_TESTED
    assert "设备充电中降级" in (item.reason or "")


def test_missing_statistic_value_is_not_tested():
    on = _report("r-on", app_frame_p90_ms={"sampleCount": 50, "median": None})
    off = _report("r-off", app_frame_p90_ms=_entry(10.0))

    result = overhead.compare_overhead(
        on, off, metrics=["app_frame_p90_ms"], threshold_pct=10.0
    )

    item = _by_metric(result)["app_frame_p90_ms"]
    assert item.status == overhead.STATUS_NOT_TESTED
    assert "median" in (item.reason or "")


def test_zero_baseline_keeps_absolute_delta_but_refuses_relative_judgement():
    on = _report("r-on", app_frame_jank_ratio_pct=_entry(2.0))
    off = _report("r-off", app_frame_jank_ratio_pct=_entry(0.0))

    result = overhead.compare_overhead(
        on, off, metrics=["app_frame_jank_ratio_pct"], threshold_pct=10.0
    )

    item = _by_metric(result)["app_frame_jank_ratio_pct"]
    assert item.status == overhead.STATUS_NOT_TESTED
    assert item.delta == pytest.approx(2.0)
    assert item.delta_pct is None
    assert "相对差不可算" in (item.reason or "")


# --- 总体结论与契约错误 ---------------------------------------------------


def test_one_exceeding_metric_pulls_overall_verdict():
    on = _report("r-on", app_frame_p90_ms=_entry(10.0), app_frame_p99_ms=_entry(40.0))
    off = _report("r-off", app_frame_p90_ms=_entry(10.0), app_frame_p99_ms=_entry(20.0))

    result = overhead.compare_overhead(
        on, off, metrics=["app_frame_p90_ms", "app_frame_p99_ms"], threshold_pct=5.0
    )

    assert result.status == overhead.STATUS_EXCEEDS_THRESHOLD
    payload = result.as_dict()
    assert payload["notTestedMetrics"] == []
    assert len(payload["metrics"]) == 2


def test_untested_metric_is_listed_even_when_overall_passes():
    on = _report("r-on", app_frame_p90_ms=_entry(10.0), page_load_ms=_entry(500.0))
    off = _report("r-off", app_frame_p90_ms=_entry(10.0))

    result = overhead.compare_overhead(
        on, off, metrics=["app_frame_p90_ms", "page_load_ms"], threshold_pct=10.0
    )

    assert result.status == overhead.STATUS_WITHIN_THRESHOLD
    assert result.as_dict()["notTestedMetrics"] == ["page_load_ms"]
    assert "page_load_ms" in (result.reason or "")


def test_unknown_metric_key_is_rejected_early():
    with pytest.raises(ValueError, match="未知指标"):
        overhead.compare_overhead(_report("a"), _report("b"), metrics=["no_such_metric"])


def test_empty_metric_list_is_rejected():
    with pytest.raises(ValueError, match="至少需要一个"):
        overhead.compare_overhead(_report("a"), _report("b"), metrics=[])


def test_bad_statistic_is_rejected():
    with pytest.raises(ValueError, match="statistic"):
        overhead.compare_overhead(_report("a"), _report("b"), statistic="p95")


def test_duplicate_metric_keys_are_compared_once():
    on = _report("r-on", app_frame_p90_ms=_entry(10.0))
    off = _report("r-off", app_frame_p90_ms=_entry(10.0))

    result = overhead.compare_overhead(
        on, off, metrics=["app_frame_p90_ms", "app_frame_p90_ms"], threshold_pct=5.0
    )

    assert len(result.metrics) == 1


def test_inputs_are_not_mutated():
    on = _report("r-on", app_frame_p90_ms=_entry(10.0))
    off = _report("r-off", app_frame_p90_ms=_entry(10.0))
    snapshot = (dict(on), dict(off))

    overhead.compare_overhead(on, off, metrics=["app_frame_p90_ms"], threshold_pct=5.0)

    assert (on, off) == snapshot


# --- kit 门面（只读，不触设备） -------------------------------------------


def _kit(tmp_path):
    adb = tmp_path / "adb.exe"
    adb.write_bytes(b"x")
    return kit_module.PerfKit(
        adb_path=str(adb), serial="749622c9", runs_dir=tmp_path / "runs"
    )


def test_kit_compare_overhead_returns_json_ready_payload(tmp_path):
    on = _report("r-on", app_frame_p90_ms=_entry(11.0))
    off = _report("r-off", app_frame_p90_ms=_entry(10.0))

    payload = _kit(tmp_path).compare_overhead(
        on, off, metrics=["app_frame_p90_ms"], threshold_pct=10.0
    )

    assert payload["status"] == overhead.STATUS_WITHIN_THRESHOLD
    assert payload["onRunId"] == "r-on" and payload["offRunId"] == "r-off"
    assert payload["metrics"][0]["deltaPct"] == pytest.approx(10.0)
    assert payload["metrics"][0]["unit"] == "ms"
    assert payload["metrics"][0]["labelZh"]


def test_kit_compare_overhead_without_threshold_is_not_tested(tmp_path):
    on = _report("r-on", app_frame_p90_ms=_entry(11.0))
    off = _report("r-off", app_frame_p90_ms=_entry(10.0))

    payload = _kit(tmp_path).compare_overhead(on, off, metrics=["app_frame_p90_ms"])

    assert payload["status"] == overhead.STATUS_NOT_TESTED
    assert payload["thresholdPct"] is None
