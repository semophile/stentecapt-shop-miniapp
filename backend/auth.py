import hashlib
import hmac
import json
import time
from urllib.parse import parse_qsl


class AuthError(ValueError):
    pass


def validate_init_data(raw: str, token: str, now: int | None = None) -> dict:
    if not token or not raw or len(raw) > 16384:
        raise AuthError("invalid_auth")
    try:
        pairs = parse_qsl(raw, keep_blank_values=True, strict_parsing=True)
        fields = dict(pairs)
        if len(pairs) != len(fields):
            raise ValueError
        received_hash = fields.pop("hash")
        check = "\n".join(f"{key}={value}" for key, value in sorted(fields.items()))
        secret = hmac.new(b"WebAppData", token.encode(), hashlib.sha256).digest()
        expected = hmac.new(secret, check.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected, received_hash):
            raise ValueError
        timestamp = int(fields["auth_date"])
        current = int(time.time()) if now is None else now
        if timestamp > current or current - timestamp > 3600:
            raise ValueError
        user = json.loads(fields["user"])
        if type(user.get("id")) is not int or user["id"] <= 0:
            raise ValueError
        return {key: user[key] for key in ("id", "first_name", "last_name", "username", "photo_url") if key in user}
    except (ValueError, KeyError, TypeError, AttributeError):
        raise AuthError("invalid_auth") from None
