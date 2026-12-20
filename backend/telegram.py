import json
import mimetypes
from pathlib import Path
import re

import httpx


class TelegramError(RuntimeError):
    def __init__(self, code="telegram_unavailable"):
        self.code = code
        super().__init__(code)


class Telegram:
    def __init__(self, token):
        self.token = token
        self.client = httpx.AsyncClient(timeout=httpx.Timeout(40, connect=10), follow_redirects=False)

    async def close(self):
        await self.client.aclose()

    async def call(self, method, data=None, file: Path | None = None, field="document", mime=None):
        try:
            url = f"https://api.telegram.org/bot{self.token}/{method}"
            if file:
                form = {key: json.dumps(value) if isinstance(value, (dict, list)) else str(value) for key, value in (data or {}).items() if value is not None}
                with file.open("rb") as stream:
                    response = await self.client.post(url, data=form, files={field: (file.name, stream, mime or mimetypes.guess_type(file.name)[0] or "application/octet-stream")})
            else:
                response = await self.client.post(url, json=data or {})
            result = response.json()
            if not result.get("ok"):
                description = str(result.get("description", "")).lower()
                unsupported = result.get("error_code") == 404 or any(text in description for text in ("method not found", "unknown method", "rich messages are not supported"))
                if method.lower() == "sendrichmessage" and unsupported:
                    raise TelegramError("rich_messages_unsupported")
                if result.get("error_code") == 400 and "message is not modified" in str(result.get("description", "")).lower():
                    raise TelegramError("telegram_message_not_modified")
                # Telegram's response text may contain user content; keep only a numeric safe code.
                raise TelegramError(f"telegram_{int(result.get('error_code', 500))}")
            return result.get("result")
        except TelegramError:
            raise
        except (httpx.HTTPError, ValueError, OSError, TypeError):
            raise TelegramError() from None

    async def download(self, file_id, maximum=10*1024*1024):
        result = await self.call("getFile", {"file_id": file_id})
        path = result.get("file_path", "")
        if not re.fullmatch(r"[A-Za-z0-9_./-]+", path) or ".." in path or path.startswith("/") or result.get("file_size", 0) > maximum:
            raise TelegramError("telegram_invalid_file")
        content = bytearray()
        try:
            async with self.client.stream("GET", f"https://api.telegram.org/file/bot{self.token}/{path}") as response:
                if response.status_code != 200:
                    raise TelegramError("telegram_file_unavailable")
                async for chunk in response.aiter_bytes(65536):
                    content.extend(chunk)
                    if len(content) > maximum:
                        raise TelegramError("telegram_file_too_large")
        except httpx.HTTPError:
            raise TelegramError() from None
        return bytes(content)
