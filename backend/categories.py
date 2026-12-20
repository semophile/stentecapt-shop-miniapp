import unicodedata


def normalize_category_name(value: str) -> tuple[str, str]:
    """Stable display name and Unicode-aware uniqueness key."""
    if not isinstance(value, str):
        raise ValueError("invalid_category_name")
    normalized = unicodedata.normalize("NFKC", value)
    if any(unicodedata.category(character).startswith("C") for character in normalized):
        raise ValueError("invalid_category_name")
    name = " ".join(normalized.split())
    if not name or len(name) > 100:
        raise ValueError("invalid_category_name")
    return name, name.casefold()
