"""Calendar dates for the forecast steps."""

import numpy as np


def next_session_dates(history: list[str], count: int) -> list[str]:
    """Return the `count` session dates after the last date in `history`.

    One forecast step is one price row, i.e. one trading session. Weekends are
    skipped unless the recent history regularly has weekend prices. Then the
    weekdays it has prices on count: all for crypto, Sunday to Thursday for
    some stock exchanges.

    Limit: exchange holidays are not known here, so a holiday on a weekday is
    still labelled as a session and the labels after it are too early.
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
    ).astype(str).tolist()
