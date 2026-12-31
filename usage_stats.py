"""
usage_stats.py
--------------
Turns an account's Excel rows into the numbers the dashboard draws.

TOU period per half hour:
  * Category from the API when present (e.g. "peak_energy_charge" / "off_peak_energy_charge").
  * Older rows (non-TOU tariff, no Category) use TNB's TOU rule: peak = Mon-Fri 14:00-22:00,
    except 15 Federal public holidays (whole day off-peak). Those rows are flagged "estimated".
"""

from __future__ import annotations

from calendar import monthrange
from datetime import date, timedelta

import pandas as pd

from tnb_data import COL_CATEGORY, COL_KWH, COL_TIMESTAMP

PEAK_START_HOUR, PEAK_END_HOUR = 14, 22

# 15 Federal public holidays (all-day off-peak), same list as the old dashboard.
PUBLIC_HOLIDAYS = frozenset(date.fromisoformat(d) for d in (
    "2024-01-01 2024-02-10 2024-02-11 2024-04-10 2024-04-11 2024-05-01 2024-05-22 2024-06-03 "
    "2024-06-17 2024-07-07 2024-08-31 2024-09-15 2024-09-16 2024-10-31 2024-12-25 "
    "2025-01-01 2025-01-29 2025-01-30 2025-03-31 2025-04-01 2025-05-01 2025-05-12 2025-06-02 "
    "2025-06-07 2025-06-27 2025-08-31 2025-09-05 2025-09-16 2025-10-20 2025-12-25 "
    "2026-01-01 2026-02-17 2026-02-18 2026-03-21 2026-03-22 2026-05-01 2026-05-27 2026-05-31 "
    "2026-06-01 2026-06-17 2026-08-25 2026-08-31 2026-09-16 2026-11-08 2026-12-25 "
    "2027-01-01 2027-02-06 2027-02-07 2027-03-10 2027-03-11 2027-05-01 2027-05-17 2027-05-20 "
    "2027-06-06 2027-06-07 2027-08-15 2027-08-31 2027-09-16 2027-10-28 2027-12-25 "
    "2028-01-01 2028-01-26 2028-01-27 2028-02-27 2028-02-28 2028-05-01 2028-05-05 2028-05-09 "
    "2028-05-25 2028-06-05 2028-08-03 2028-08-31 2028-09-16 2028-10-17 2028-12-25 "
    "2029-01-01 2029-02-13 2029-02-14 2029-02-15 2029-02-16 2029-04-24 2029-05-01 2029-05-15 "
    "2029-05-28 2029-06-04 2029-07-24 2029-08-31 2029-09-16 2029-11-05 2029-12-25 "
    "2030-01-01 2030-02-03 2030-02-04 2030-02-05 2030-02-06 2030-04-14 2030-05-01 "
    "2030-05-04 2030-05-16 2030-06-03 2030-07-13 2030-08-31 2030-09-16 2030-10-26 2030-12-25"
).split())

RANGES = {"30": 30, "60": 60, "90": 90, "180": 180, "365": 365, "all": None}

def billing_cycle_start(today: date, start_day: int) -> date:
    """First day of the billing cycle that contains `today`. A start day the month does not have
    (e.g. 31 in February) falls on the month's last day."""
    def in_month(year: int, month: int) -> date:
        return date(year, month, min(start_day, monthrange(year, month)[1]))

    start = in_month(today.year, today.month)
    if start > today:
        previous = today.replace(day=1) - timedelta(days=1)
        start = in_month(previous.year, previous.month)
    return start


def _monthly_by_billing_cycle(data: pd.DataFrame, start_day: int) -> dict:
    """Last 24 billing cycles, each labelled by the month it starts in."""
    dates = data[COL_TIMESTAMP].dt.date
    starts = dates.map({d: billing_cycle_start(d, start_day) for d in dates.unique()})
    totals = _split(data, starts).tail(24)
    # 31 days after a cycle starts is always inside the next cycle.
    ends = [billing_cycle_start(s + timedelta(days=31), start_day) - timedelta(days=1) for s in totals.index]
    return {"labels": [f"{s:%Y-%m}" for s in totals.index],
            "periods": [f"{s} to {e}" for s, e in zip(totals.index, ends)],
            "peak": _r(totals["peak"]), "offpeak": _r(totals["offpeak"])}


def classify(df: pd.DataFrame) -> pd.DataFrame:
    """Add `peak` (bool) and `estimated` (bool) columns. Returns a new frame."""
    out = df.copy()
    cat = out[COL_CATEGORY].fillna("").astype(str).str.lower()
    ts = out[COL_TIMESTAMP]
    rule_peak = ((ts.dt.weekday < 5) & (ts.dt.hour >= PEAK_START_HOUR) & (ts.dt.hour < PEAK_END_HOUR)
                 & ~ts.dt.date.isin(PUBLIC_HOLIDAYS))
    has_cat = cat.str.contains("peak")
    api_peak = has_cat & ~cat.str.contains("off")
    out["peak"] = api_peak.where(has_cat, rule_peak)
    out["estimated"] = ~has_cat
    return out


def _split(frame: pd.DataFrame, key) -> pd.DataFrame:
    grouped = frame.groupby([key, "peak"])[COL_KWH].sum().unstack(fill_value=0.0)
    for col in (True, False):
        if col not in grouped.columns:
            grouped[col] = 0.0
    return grouped.rename(columns={True: "peak", False: "offpeak"})[["peak", "offpeak"]]


def summarise(df: pd.DataFrame, range_key: str = "30", *, today: date | None = None,
              billing_start_day: int = 1, day: str = "") -> dict:
    """Everything the dashboard needs for one account, JSON-ready."""
    if df.empty:
        return {"empty": True}
    data = classify(df.dropna(subset=[COL_KWH]))
    last_ts = data[COL_TIMESTAMP].max()
    # "billing", "last_billing" and "ytd" count from the calendar (today); the others back from the latest reading.
    today = today or date.today()
    since = until = None  # until: last day of a fixed period
    custom = ":" in range_key  # "YYYY-MM-DD:YYYY-MM-DD", e.g. a bar picked in the Monthly totals chart
    if custom:
        since, until = (date.fromisoformat(part) for part in range_key.split(":"))
    elif range_key == "billing":
        since = billing_cycle_start(today, billing_start_day)
    elif range_key == "last_billing":
        until = billing_cycle_start(today, billing_start_day) - timedelta(days=1)
        since = billing_cycle_start(until, billing_start_day)
    elif range_key == "ytd":
        since = date(today.year, 1, 1)
    if since is not None:
        window = data[data[COL_TIMESTAMP] >= pd.Timestamp(since)]
        if until is not None:
            window = window[window[COL_TIMESTAMP] < pd.Timestamp(until + timedelta(days=1))]
    else:
        days = RANGES.get(range_key, 30)
        window = data if days is None else data[data[COL_TIMESTAMP] >= last_ts.normalize() - pd.Timedelta(days=days - 1)]

    daily = _split(window, window[COL_TIMESTAMP].dt.date)
    monthly = _split(data, data[COL_TIMESTAMP].dt.to_period("M").astype(str)).tail(24)

    slot = window[COL_TIMESTAMP].dt.hour * 2 + window[COL_TIMESTAMP].dt.minute // 30
    weekend = window[COL_TIMESTAMP].dt.weekday >= 5
    profile = window.groupby([weekend, slot])[COL_KWH].mean().unstack(level=0)

    day_counts = data.groupby(data[COL_TIMESTAMP].dt.date).size()
    complete_days = day_counts[day_counts >= 48].index
    latest_day = max(complete_days) if len(complete_days) else last_ts.date()
    # The single-day chart shows the day the user picked; none, or a future one, means the latest full day.
    # For a picked period the default is its last day that has readings.
    if custom and len(window):
        latest_day = window[COL_TIMESTAMP].max().date()
    shown_day = date.fromisoformat(day) if day else latest_day
    if shown_day > today:
        shown_day = latest_day
    one_day = data[data[COL_TIMESTAMP].dt.date == shown_day]

    total = float(window[COL_KWH].sum())
    peak_total = float(window.loc[window["peak"], COL_KWH].sum())
    daily_totals = daily.sum(axis=1)
    # Lowest day and daily average: only days with all 48 readings, a partial day looks falsely low.
    full_totals = daily_totals[daily_totals.index.isin(complete_days)]
    return {
        "empty": False,
        "range": range_key,
        "kpi": {
            "total_kwh": round(total, 2),
            "avg_daily_kwh": round(float(full_totals.mean()), 2) if len(full_totals) else None,
            "peak_pct": round(100 * peak_total / total, 1) if total else 0,
            "peak_kwh": round(peak_total, 2),
            "offpeak_kwh": round(total - peak_total, 2),
            "min_day": str(full_totals.idxmin()) if len(full_totals) else None,
            "min_day_kwh": round(float(full_totals.min()), 2) if len(full_totals) else None,
            "max_day": str(daily_totals.idxmax()) if len(daily_totals) else None,
            "max_day_kwh": round(float(daily_totals.max()), 2) if len(daily_totals) else 0,
            "days": int(len(daily_totals)),
            "estimated_pct": round(100 * float(window["estimated"].mean()), 1) if len(window) else 0,
            "since": since.isoformat() if since else None,
            "until": until.isoformat() if until else None,
            "first": data[COL_TIMESTAMP].min().strftime("%Y-%m-%d %H:%M"),
            "latest": last_ts.strftime("%Y-%m-%d %H:%M"),
            "rows": int(len(data)),
        },
        "daily": {"labels": [str(d) for d in daily.index],
                  "peak": _r(daily["peak"]), "offpeak": _r(daily["offpeak"])},
        "monthly": {"labels": list(monthly.index),
                    "peak": _r(monthly["peak"]), "offpeak": _r(monthly["offpeak"])},
        "monthly_billing": _monthly_by_billing_cycle(data, billing_start_day),
        "profile": {"labels": [f"{h // 2:02d}:{(h % 2) * 30:02d}" for h in range(48)],
                    "weekday": _r(profile.get(False, pd.Series(dtype=float)).reindex(range(48))),
                    "weekend": _r(profile.get(True, pd.Series(dtype=float)).reindex(range(48)))},
        "day": {"date": str(shown_day),
                "labels": [t.strftime("%H:%M") for t in one_day[COL_TIMESTAMP]],
                "kwh": _r(one_day[COL_KWH]), "peak": [bool(p) for p in one_day["peak"]]},
    }


def _r(series: pd.Series) -> list:
    return [None if pd.isna(v) else round(float(v), 3) for v in series]
