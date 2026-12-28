"""Calendar dates for the forecast steps."""

import numpy as np


def next_session_dates(history: list[str], count: int) -> list[str]:
    """Return the `count` session dates after the last date in `history`.

    One forecast step is one price row, i.e. one trading session. Weekends are
    skipped unless the history regularly has weekend prices (such as crypto).

    Limit: exchange holidays are not known here, so a holiday on a weekday is
    still labelled as a session and the labels after it are too early. Markets
    with a different trading week (such as Sunday to Thursday) get daily dates.
    """
    days = np.array(history, dtype="datetime64[D]")
    # Daily trading gives about 2 weekend rows in 7. The 10% threshold ignores
    # the rare special weekend session some stock exchanges hold.
    trades_weekends = np.mean(~np.is_busday(days)) > 0.1
    return np.busday_offset(
        days[-1],
        np.arange(1, count + 1),
        roll="backward",
        weekmask="1111111" if trades_weekends else "1111100",
    ).astype(str).tolist()
