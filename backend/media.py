from io import BytesIO
from pathlib import Path
import uuid
import warnings
import re

from PIL import Image, ImageOps, UnidentifiedImageError

from .store import ShopError

MAX_RECEIPT = 10 * 1024 * 1024
Image.MAX_IMAGE_PIXELS = 25_000_000


def save_product_image(content: bytes, media_dir: Path, name: str | None = None) -> str:
    if not content:
        raise ShopError("invalid_image")
    if len(content) > MAX_RECEIPT:
        raise ShopError("image_too_large", 413)
    name = name or uuid.uuid4().hex
    if not re.fullmatch(r"[a-f0-9]{32}", name):
        raise ShopError("invalid_image_name")
    staging = uuid.uuid4().hex
    original_temp = media_dir / f".{name}-{staging}.webp"
    thumbnail_temp = media_dir / f".{name}-{staging}-thumb.webp"
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(BytesIO(content)) as image:
                if image.format not in {"JPEG", "PNG", "WEBP"}:
                    raise ValueError
                image = ImageOps.exif_transpose(image).convert("RGB")
                image.thumbnail((1600, 1600))
                image.save(original_temp, "WEBP", quality=84, method=4)
                image.thumbnail((500, 650))
                image.save(thumbnail_temp, "WEBP", quality=78, method=4)
        original_temp.replace(media_dir / f"{name}.webp")
        thumbnail_temp.replace(media_dir / f"{name}-thumb.webp")
        return name
    except (OSError, ValueError, SyntaxError, UnidentifiedImageError, Image.DecompressionBombError, Image.DecompressionBombWarning):
        for path in (original_temp, thumbnail_temp):
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
        raise ShopError("invalid_image") from None


def save_receipt(content: bytes, directory: Path) -> tuple[str, str]:
    if not content or len(content) > MAX_RECEIPT:
        raise ShopError("receipt_too_large", 413)
    if content.startswith(b"%PDF-"):
        extension, mime = "pdf", "application/pdf"
    else:
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("error", Image.DecompressionBombWarning)
                with Image.open(BytesIO(content)) as image:
                    if image.format not in {"JPEG", "PNG"}:
                        raise ValueError
                    image.verify()
                    extension, mime = ("jpg", "image/jpeg") if image.format == "JPEG" else ("png", "image/png")
        except (OSError, ValueError, SyntaxError, UnidentifiedImageError, Image.DecompressionBombError, Image.DecompressionBombWarning):
            raise ShopError("invalid_receipt_format") from None
    path = directory / f"{uuid.uuid4().hex}.{extension}"
    with path.open("xb") as file:
        file.write(content)
    try:
        path.chmod(0o600)
    except OSError:
        pass
    return str(path), mime
