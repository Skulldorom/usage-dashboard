from math import floor


def quota_left_text(remaining: float, used: float | None = None) -> str:
    """Format a percentage allowance with the same rounding as the clients."""
    used = 100 - remaining if used is None else used
    left = 0 if used >= 100 else max(0, min(100, remaining))
    text = f"{floor(left + 0.5)}% left"
    if used > 100:
        text += f" · {floor(used - 100 + 0.5)}% over limit"
    if abs(used + remaining - 100) > 1 and not (used >= 100 and abs(remaining) <= 1):
        text += f" · Conflicting reading: reported {floor(used + 0.5)}% used and {floor(remaining + 0.5)}% left"
    return text
