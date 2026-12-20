"""Prices are whole roubles; apply the global discount once to the base price."""


def discounted_price(base_price: int | None, percent: int) -> int | None:
    if base_price is None:
        return None
    # Integer half-up rounding avoids binary floating point and repeated discounts.
    return (base_price * (100 - percent) + 50) // 100
