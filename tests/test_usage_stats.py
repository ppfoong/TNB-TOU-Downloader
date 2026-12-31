import json
import re
from datetime import date, datetime
from pathlib import Path

import pandas as pd
import pytest

import usage_stats
from conftest import make_days


def frame(rows):
    return pd.DataFrame({"Timestamp": [r.timestamp for r in rows], "kWh": [r.kwh for r in rows],
                         "RatePlan": [r.rateplan for r in rows], "Category": [r.category for r in rows]})


def test_classify_uses_category_when_present():
    df = frame(make_days(date(2026, 10, 26), date(2026, 10, 27), category="peak_energy_charge"))
    out = usage_stats.classify(df)
    assert out["peak"].all() and not out["estimated"].any()
    df2 = frame(make_days(date(2026, 10, 26), date(2026, 10, 27), category="off_peak_energy_charge"))
    assert not usage_stats.classify(df2)["peak"].any()


def test_classify_rule_for_old_rows_weekday_weekend_and_holiday():
    # Mon 2026-10-26 (weekday), Sat 2026-10-31 (weekend), Thu 2026-12-25 (holiday)
    rows = []
    for d in (date(2026, 10, 26), date(2026, 10, 31), date(2026, 12, 25)):
        rows += make_days(d, date.fromordinal(d.toordinal() + 1), category="")
    out = usage_stats.classify(frame(rows))
    weekday = out[out["Timestamp"].dt.date == date(2026, 10, 26)]
    assert weekday["peak"].sum() == 16  # 14:00-22:00 = 16 half hours
    assert weekday.loc[weekday["Timestamp"] == datetime(2026, 10, 26, 14, 0), "peak"].item()
    assert not weekday.loc[weekday["Timestamp"] == datetime(2026, 10, 26, 22, 0), "peak"].item()
    assert out[out["Timestamp"].dt.date != date(2026, 10, 26)]["peak"].sum() == 0
    assert out["estimated"].all()


def test_summarise_shapes_and_totals():
    rows = make_days(date(2026, 8, 1), date(2026, 10, 28), kwh=0.5, category="")
    s = usage_stats.summarise(frame(rows), "30")
    assert s["kpi"]["days"] == 30
    assert s["kpi"]["total_kwh"] == 30 * 24.0
    assert s["kpi"]["avg_daily_kwh"] == 24.0
    assert s["kpi"]["latest"] == "2026-10-27 23:30"
    assert len(s["daily"]["labels"]) == 30 and s["daily"]["labels"][-1] == "2026-10-27"
    assert s["monthly"]["labels"] == ["2026-08", "2026-09", "2026-10"]
    assert len(s["profile"]["weekday"]) == 48 and s["profile"]["weekday"][0] == 0.5
    assert s["day"]["date"] == "2026-10-27" and len(s["day"]["kwh"]) == 48
    assert usage_stats.summarise(frame(rows), "all")["kpi"]["days"] == 88


def test_summarise_empty():
    assert usage_stats.summarise(pd.DataFrame(columns=["Timestamp", "kWh", "RatePlan", "Category"]))["empty"]

def test_summarise_lowest_and_average_ignore_incomplete_days():
    rows = make_days(date(2026, 10, 1), date(2026, 10, 4), kwh=0.5)
    partial = make_days(date(2026, 10, 4), date(2026, 10, 5), kwh=0.5)[:4]  # 2 hours only
    k = usage_stats.summarise(frame(rows + partial), "30")["kpi"]
    assert k["min_day_kwh"] == 24.0 and k["min_day"] != "2026-10-04"
    assert k["avg_daily_kwh"] == 24.0
    assert k["days"] == 4 and k["total_kwh"] == 74.0

    none_complete = usage_stats.summarise(frame(partial), "30")["kpi"]
    assert none_complete["min_day"] is None and none_complete["avg_daily_kwh"] is None


def test_app_window_loads_only_local_scripts():
    ui = Path(__file__).parent.parent / "ui"
    sources = re.findall(r'<script src="([^"]+)"', (ui / "index.html").read_text(encoding="utf-8"))
    assert sources and all((ui / src).is_file() for src in sources)

@pytest.mark.parametrize("today, day, expected", [
    (date(2026, 12, 30), 5, date(2026, 12, 5)),
    (date(2027, 1, 3), 5, date(2026, 12, 5)),
    (date(2026, 12, 5), 5, date(2026, 12, 5)),
    (date(2027, 2, 28), 31, date(2027, 2, 28)),
    (date(2027, 3, 30), 31, date(2027, 2, 28)),
    (date(2028, 3, 1), 30, date(2028, 2, 29)),
])
def test_billing_cycle_start(today, day, expected):
    assert usage_stats.billing_cycle_start(today, day) == expected


def test_summarise_billing_month_and_ytd():
    df = frame(make_days(date(2025, 12, 1), date(2027, 1, 4), kwh=0.5))
    k = usage_stats.summarise(df, "billing", today=date(2027, 1, 3), billing_start_day=5)["kpi"]
    assert k["since"] == "2026-12-05" and k["days"] == 30
    k = usage_stats.summarise(df, "ytd", today=date(2027, 1, 3))["kpi"]
    assert k["since"] == "2027-01-01" and k["days"] == 3 and k["total_kwh"] == 72.0


def test_summarise_billing_month_without_readings_yet():
    df = frame(make_days(date(2026, 12, 1), date(2026, 12, 5)))
    s = usage_stats.summarise(df, "billing", today=date(2026, 12, 5), billing_start_day=5)
    json.dumps(s, allow_nan=False)  # the window must be able to receive it
    assert not s["empty"] and s["kpi"]["days"] == 0 and s["kpi"]["total_kwh"] == 0
    assert s["kpi"]["min_day"] is None and s["daily"]["labels"] == []
    assert s["day"]["date"] == "2026-12-04"

@pytest.mark.parametrize("today, day, since, until, days", [
    (date(2026, 12, 30), 5, "2026-11-05", "2026-12-04", 30),
    (date(2027, 1, 3), 5, "2026-11-05", "2026-12-04", 30),
    (date(2026, 12, 5), 5, "2026-11-05", "2026-12-04", 30),
    (date(2027, 1, 10), 1, "2026-12-01", "2026-12-31", 31),
    (date(2027, 3, 30), 31, "2027-01-31", "2027-02-27", 28),
])


def test_summarise_last_billing_month(today, day, since, until, days):
    df = frame(make_days(date(2026, 10, 1), date(2027, 4, 1), kwh=0.5))
    k = usage_stats.summarise(df, "last_billing", today=today, billing_start_day=day)["kpi"]
    assert (k["since"], k["until"], k["days"]) == (since, until, days)
    assert k["total_kwh"] == days * 24.0


def test_monthly_totals_by_billing_cycle():
    df = frame(make_days(date(2026, 11, 1), date(2027, 1, 10), kwh=0.5))
    m = usage_stats.summarise(df, "30", billing_start_day=5)["monthly_billing"]
    assert m["labels"] == ["2026-10", "2026-11", "2026-12", "2027-01"]
    assert m["periods"][2] == "2026-12-05 to 2027-01-04"
    totals = [p + o for p, o in zip(m["peak"], m["offpeak"])]
    assert totals == [4 * 24.0, 30 * 24.0, 31 * 24.0, 5 * 24.0]


def test_billing_cycles_with_start_day_31():
    df = frame(make_days(date(2027, 1, 31), date(2027, 4, 1)))
    m = usage_stats.summarise(df, "all", billing_start_day=31)["monthly_billing"]
    assert m["periods"] == ["2027-01-31 to 2027-02-27", "2027-02-28 to 2027-03-30", "2027-03-31 to 2027-04-29"]


def test_summarise_day_chart_follows_the_picked_date():
    rows = make_days(date(2026, 10, 1), date(2026, 10, 3)) + make_days(date(2026, 10, 3), date(2026, 10, 4))[:4]
    df = frame(rows)
    pick = lambda day: usage_stats.summarise(df, "30", today=date(2026, 10, 3), day=day)["day"]
    assert pick("")["date"] == "2026-10-02"  # the latest full day
    assert pick("2026-10-01")["date"] == "2026-10-01" and len(pick("2026-10-01")["kwh"]) == 48
    assert len(pick("2026-10-03")["kwh"]) == 4
    assert pick("2026-10-04")["date"] == "2026-10-02"  # future
    assert pick("2026-09-01")["kwh"] == []


def test_summarise_picked_period():
    df = frame(make_days(date(2026, 10, 1), date(2026, 12, 11), kwh=0.5))
    s = usage_stats.summarise(df, "2026-11-01:2026-11-30", today=date(2026, 12, 11))
    assert (s["kpi"]["days"], s["kpi"]["total_kwh"]) == (30, 720.0)
    assert s["day"]["date"] == "2026-11-30"  # last day of the period
    current = usage_stats.summarise(df, "2026-12-01:2026-12-31", today=date(2026, 12, 11))
    assert current["day"]["date"] == "2026-12-10" and current["kpi"]["days"] == 10
