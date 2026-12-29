"""Calendar dates for the forecast steps."""

import numpy as np

_DAY = np.timedelta64(1, "D")


def _easter(year: int) -> np.datetime64:
    """Easter Sunday, by the usual calculation for the Gregorian calendar."""
    a, b, c = year % 19, year // 100, year % 100
    h = (19 * a + b - b // 4 - (b - (b + 8) // 25 + 1) // 3 + 15) % 30
    k = (32 + 2 * (b % 4) + 2 * (c // 4) - h - c % 4) % 7
    m = (a + 11 * h + 22 * k) // 451
    return np.datetime64(f"{year}-03-22") + (h + k - 7 * m) * _DAY


def _new_york_closures(year: int) -> list[np.datetime64]:
    """The regular full-day closures of the New York exchanges, on weekdays."""
    def nth(weekday: str, month: int, n: int):  # n = 0 is the last one of the month before
        return np.busday_offset(f"{year}-{month:02}", n - 1, roll="forward", weekmask=weekday)

    closures = [
        nth("Mon", 1, 3),  # Martin Luther King Jr. Day
        nth("Mon", 2, 3),  # Washington's Birthday
        _easter(year) - 2 * _DAY,  # Good Friday
        nth("Mon", 6, 0),  # Memorial Day
        nth("Mon", 9, 1),  # Labor Day
        nth("Thu", 11, 4),  # Thanksgiving
    ]
    # New Year's Day, Juneteenth (since 2022), Independence Day and Christmas
    for day in ["01-01", "06-19", "07-04", "12-25"] if year >= 2022 else ["01-01", "07-04", "12-25"]:
        date = np.datetime64(f"{year}-{day}")
        if np.is_busday(date):
            closures.append(date)
        elif np.is_busday(date + _DAY):  # a Sunday moves to the Monday after
            closures.append(date + _DAY)
        elif day != "01-01":  # a Saturday to the Friday before, but not into the old year
            closures.append(date - _DAY)
    return closures


def _closures_for(ticker: str, days: np.ndarray) -> list[np.datetime64]:
    """The New York closures around the last of `days`, or none if `ticker` trades elsewhere.

    Yahoo puts a dot in the tickers of other exchanges (0700.HK) and "=" in those of
    currencies and futures. Other tickers can still trade elsewhere, such as the index
    ^FTSE, so prices on a New York closure in about the last year rule them out too.
    """
    if not ticker or "." in ticker or "=" in ticker:
        return []
    year = days[-1].astype("datetime64[Y]").astype(int) + 1970
    closures = [date for y in (year - 1, year, year + 1) for date in _new_york_closures(y)]
    return [] if np.isin(days[-250:], closures).any() else closures


def next_session_dates(history: list[str], count: int, ticker: str = "") -> list[str]:
    """Return the `count` session dates after the last date in `history`.

    One forecast step is one price row, i.e. one trading session. Weekends are
    skipped unless the recent history regularly has weekend prices. Then the
    weekdays it has prices on count: all for crypto, Sunday to Thursday for
    some stock exchanges. The regular holidays of the New York exchanges are
    skipped for a `ticker` that trades there.

    Limit: holidays of other exchanges are not known here, nor are unplanned or
    one-off closures in New York, such as for a storm or a day of mourning. Such
    a day is still labelled as a session and the labels after it are too early.
    """
    days = np.array(history, dtype="datetime64[D]")
    recent = days[-60:]  # about 12 weeks, as an exchange can change its trading week
    # Daily trading gives about 2 weekend rows in 7. The 10% threshold ignores
    # the rare special weekend session some stock exchanges hold.
    trades_weekends = np.mean(~np.is_busday(recent)) > 0.1
    weekday = (recent.astype(int) + 3) % 7  # Monday is 0; day 0 was a Thursday
    rows = np.bincount(weekday, minlength=7)
    return np.busday_offset(
        days[-1],
        np.arange(1, count + 1),
        roll="backward",
        weekmask=rows > rows.max() / 4 if trades_weekends else "1111100",
        holidays=[] if trades_weekends else _closures_for(ticker, days),
    ).astype(str).tolist()
