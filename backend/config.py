from dataclasses import dataclass, field
import os
from pathlib import Path


@dataclass
class Config:
    token: str = field(default_factory=lambda: os.getenv("BOT_TOKEN", ""))
    admin_ids: frozenset[int] = field(default_factory=lambda: frozenset(int(v) for v in os.getenv("ADMIN_IDS", "839767456,5040335118").split(",") if v.strip()))
    public_url: str = field(default_factory=lambda: os.getenv("PUBLIC_URL", "").rstrip("/"))
    data_dir: Path = field(default_factory=lambda: Path(os.getenv("DATA_DIR", "./data")).resolve())
    owner_username: str = field(default_factory=lambda: os.getenv("OWNER_USERNAME", "amersfortcreator").lstrip("@"))
    bot_username: str = field(default_factory=lambda: os.getenv("BOT_USERNAME", "").lstrip("@"))
    payment_bank: str = field(default_factory=lambda: os.getenv("PAYMENT_BANK", ""))
    payment_card: str = field(default_factory=lambda: os.getenv("PAYMENT_CARD", ""))
    payment_recipient: str = field(default_factory=lambda: os.getenv("PAYMENT_RECIPIENT", ""))

    @property
    def database(self) -> Path:
        return self.data_dir / "shop.sqlite3"
