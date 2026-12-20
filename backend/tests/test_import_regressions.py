"""Synthetic import lifecycle and event-based worker isolation regressions."""
import asyncio
import hashlib
from io import BytesIO
import json
import threading
import time

from PIL import Image
import pytest

from backend.bot import Bot
from backend.config import Config
from backend.media import save_product_image
from backend.parser import parse_post
from backend.store import ShopError, Store
from backend.telegram import TelegramError


def image_bytes():
    content = BytesIO()
    Image.new("RGB", (32, 48), "#d6d5ce").save(content, "JPEG")
    return content.getvalue()


class FakeTelegram:
    def __init__(self):
        self.calls = []
        self.downloads = []
        self.failures = {}

    async def call(self, method, data=None, file=None, **kwargs):
        self.calls.append((method, data, file))
        return {"message_id": len(self.calls)}

    async def download(self, file_id):
        self.downloads.append(file_id)
        error = self.failures.get(file_id)
        if error:
            raise error
        return image_bytes()


@pytest.fixture
def runtime(tmp_path):
    config = Config(token="000:test-synthetic", data_dir=tmp_path, public_url="https://example.test", admin_ids=frozenset({900, 901}),
        payment_bank="Synthetic Bank", payment_card="0000 0000 0000 0000", payment_recipient="Synthetic Recipient")
    store = Store(config)
    store.migrate()
    telegram = FakeTelegram()
    return store, telegram, Bot(config, store, telegram)


def forward(update_id, origin=10, caption="Synthetic jacket\nЦена: 2400", file_id="jacket-photo", album=None):
    message = {"message_id": update_id, "from": {"id": 900}, "chat": {"id": 900, "type": "private"},
        "forward_origin": {"type": "channel", "chat": {"id": -123}, "message_id": origin},
        "photo": [{"file_id": file_id}], "caption": caption}
    if album:
        message["media_group_id"] = album
    return {"update_id": update_id, "message": message}


def due(store):
    with store.connect(write=True) as db:
        db.execute("UPDATE import_groups SET due_at=0 WHERE group_key NOT LIKE 'source:%' AND group_key NOT LIKE 'processed:%'")


def order_data(product_id, key="synthetic-order-key"):
    return {"product_id": product_id, "request_key": key, "full_name": "Synthetic Buyer", "phone": "+79000000000", "city": "Synthetic", "ozon_address": "Synthetic Ozon address"}


@pytest.mark.asyncio
@pytest.mark.parametrize("origin", [None, {"type": "user", "sender_user": {"id": 900}}, {"type": "hidden_user", "sender_user_name": "Synthetic"}])
async def test_direct_and_saved_messages_photo_import(runtime, origin):
    store, _, bot = runtime
    update = forward(901, caption="Synthetic jacket\nЦена: 3500")
    if origin is None:
        update["message"].pop("forward_origin")
    else:
        update["message"]["forward_origin"] = origin
    await bot.handle(update)
    due(store)
    await bot.flush_imports()
    item = store.products(admin=True)[0]
    assert item["status"] == "draft" and item["price"] == 3500
    assert len(item["images"]) == 1
    await bot.handle(update)
    assert len(store.products(admin=True)) == 1


@pytest.mark.asyncio
async def test_direct_photo_album_and_image_document(runtime):
    store, _, bot = runtime
    for ident in [910, 911]:
        update = forward(ident, album="direct-album", file_id=f"direct-{ident}", caption="Synthetic jacket\nЦена: 3500" if ident == 910 else "")
        update["message"].pop("forward_origin")
        await bot.handle(update)
    due(store)
    await bot.flush_imports()
    assert len(store.products(admin=True)) == 1
    assert len(store.products(admin=True)[0]["images"]) == 2
    update = forward(912, caption="Synthetic sweater\nЦена: 2000")
    update["message"].pop("forward_origin")
    update["message"].pop("photo")
    update["message"]["document"] = {"file_id": "image-file", "mime_type": "image/png"}
    await bot.handle(update)
    due(store)
    await bot.flush_imports()
    assert len(store.products(admin=True)) == 2


@pytest.mark.asyncio
async def test_plain_admin_text_creates_idempotent_draft_nonadmin_cannot(runtime):
    store, _, bot = runtime
    update = {"update_id":920,"message":{"message_id":920,"chat":{"id":900,"type":"private"},"from":{"id":900},"text":"Synthetic jacket\nЦена: 4000"}}
    await bot.handle(update)
    await bot.handle(update)
    item = store.products(admin=True)[0]
    assert item["price"] == 4000 and item["images"] == [] and item["status"] == "draft"
    with pytest.raises(ShopError, match="price_and_photo_required"):
        store.patch_product(item["id"], {"status": "available"})
    update["message"]["chat"]["id"] = 101
    update["message"]["from"]["id"] = 101
    await bot.handle(update)
    assert len(store.products(admin=True)) == 1


@pytest.mark.asyncio
async def test_admin_buyer_uncaptioned_photo_remains_receipt(runtime):
    store, _, bot = runtime
    await bot.handle(forward(930))
    due(store)
    await bot.flush_imports()
    ident = store.products(admin=True)[0]["id"]
    store.patch_product(ident, {"status": "available"})
    order = store.create_order({"id":900}, order_data(ident))
    update = forward(931, caption="", file_id="receipt")
    update["message"].pop("forward_origin")
    await bot.handle(update)
    assert store.get_order(order["id"])["status"] == "pending_payment"
    assert len(store.products(admin=True)) == 1


@pytest.mark.asyncio
async def test_readded_old_product_returns_to_top_of_catalog(runtime):
    store, _, bot = runtime
    await bot.handle(forward(801))
    due(store)
    await bot.flush_imports()
    ident = store.products(admin=True)[0]["id"]
    with store.connect(write=True) as db:
        db.execute("UPDATE products SET created_at=1 WHERE id=?", (ident,))
        db.execute("INSERT INTO products(title,price,status,images,created_at,updated_at) VALUES('Newer jacket',5000,'available','[]',2,2)")
    store.delete_product(ident)
    await bot.handle(forward(802))
    due(store)
    await bot.flush_imports()
    store.patch_product(ident, {"status": "available"})
    assert store.catalog()["products"][0]["id"] == ident


@pytest.mark.asyncio
async def test_legacy_active_album_repost_preserves_card(runtime):
    store, _, bot = runtime
    caption = "Synthetic jacket\nЦена: 2400"
    store.add_import("album:900:legacy", 900, caption, "legacy-photo")
    due(store)
    await bot.flush_imports()
    original = store.products(admin=True)[0]
    store.patch_product(original["id"], {"title": "Edited jacket", "price": 5000, "status": "available"})
    await bot.handle(forward(701, caption=caption, file_id="legacy-photo", album="fresh-forward"))
    due(store)
    await bot.flush_imports()
    products = store.products(admin=True)
    assert len(products) == 1
    assert products[0]["id"] == original["id"]
    assert (products[0]["title"], products[0]["price"], products[0]["status"]) == ("Edited jacket", 5000, "available")


def test_ambiguous_legacy_album_never_creates_another_duplicate(runtime):
    store, _, _ = runtime
    caption = "Synthetic jacket\nЦена: 2400"
    # Existing historical ambiguity is synthetic; a new import must fail explicitly.
    for index in range(2):
        key = f"album:900:legacy-{index}"
        store.add_import(key, 900, caption, f"temporary-{index}")
        with store.connect(write=True) as db:
            db.execute("UPDATE import_groups SET file_ids=? WHERE group_key=?", (json.dumps(["shared-photo"]), key))
        store.save_import(key, parse_post(caption), [hashlib.sha256(b"shared-photo").hexdigest()[:32]])
    with pytest.raises(ShopError) as error:
        store.add_import("album:900:new-forward", 900, caption, "shared-photo")
    assert error.value.code == "import_source_conflict"
    assert len(store.products(admin=True)) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("title,category", [("Synthetic jacket", "Верхняя одежда"), ("Synthetic longsleeve", "Зипки, худи, свитшоты, лонгсливы"), ("Synthetic sweater", "Свитеры, джемперы, кардиганы")])
async def test_repeated_delete_readd_single_photo_restores_draft(runtime, title, category):
    store, telegram, bot = runtime
    product_id = None
    for cycle in range(4):
        await bot.handle(forward(10+cycle, caption=f"{title}\nЦена: 2400"))
        due(store)
        await bot.flush_imports()
        products = store.products(admin=True)
        assert len(products) == 1
        current = products[0]
        product_id = product_id or current["id"]
        assert current["id"] == product_id and current["status"] == "draft"
        assert current["category"] == category and len(current["images"]) == 1
        store.patch_product(product_id, {"status": "available"})
        if cycle < 3:
            store.delete_product(product_id)
            assert store.products(admin=True) == []
    with store.connect() as db:
        assert db.execute("SELECT count(*) FROM products").fetchone()[0] == 1
        notices = db.execute("SELECT count(*) FROM outbox WHERE event_key LIKE 'import:channel:%'").fetchone()[0]
    assert notices == 4
    assert telegram.downloads == ["jacket-photo"]


@pytest.mark.asyncio
async def test_paid_history_gets_fresh_inventory_on_readd(runtime):
    store, _, bot = runtime
    await bot.handle(forward(1))
    due(store)
    await bot.flush_imports()
    old = store.products(admin=True)[0]["id"]
    store.patch_product(old, {"status": "available"})
    order = store.create_order({"id": 101}, order_data(old))
    store.attach_receipt(order["id"], 101, "synthetic-private-path", "image/jpeg")
    store.decide(order["id"], "paid", 900)
    store.delete_product(old)
    await bot.handle(forward(2))
    due(store)
    await bot.flush_imports()
    new = store.products(admin=True)[0]
    assert new["id"] != old and new["status"] == "draft"
    assert store.get_order(order["id"])["product_id"] == old
    assert store.get_order(order["id"])["status"] == "paid"
    with store.connect() as db:
        historical = db.execute("SELECT source_key,deleted_at FROM products WHERE id=?", (old,)).fetchone()
        assert historical["source_key"] is None and historical["deleted_at"]
    store.patch_product(new["id"], {"status": "available"})
    assert store.create_order({"id": 102}, order_data(new["id"]))["status"] == "awaiting_receipt"


@pytest.mark.asyncio
async def test_album_aliases_duplicate_active_and_repeated_restoration(runtime):
    store, telegram, bot = runtime
    ident = None
    for cycle in range(3):
        album = f"forward-album-{cycle}"
        await bot.handle(forward(10+cycle*2, origin=40, album=album, file_id="front"))
        await bot.handle(forward(11+cycle*2, origin=41, album=album, file_id="back", caption=""))
        due(store)
        await bot.flush_imports()
        product = store.products(admin=True)[0]
        ident = ident or product["id"]
        assert product["id"] == ident and len(product["images"]) == 2 and product["status"] == "draft"
        store.patch_product(ident, {"title": "Editorial jacket", "price": 9999, "status": "available"})
        if cycle < 2:
            store.delete_product(ident)
    before = store.get_product(ident, admin=True)
    await bot.handle(forward(100, origin=40, album="active-duplicate", file_id="front"))
    await bot.handle(forward(101, origin=41, album="active-duplicate", file_id="back", caption=""))
    await bot.flush_imports()
    after = store.get_product(ident, admin=True)
    assert (after["title"], after["price"], after["status"], after["images"]) == (before["title"], before["price"], before["status"], before["images"])
    assert len(store.products(admin=True)) == 1
    assert set(telegram.downloads) == {"front", "back"}
    with store.connect() as db:
        aliases = db.execute("SELECT * FROM import_groups WHERE group_key LIKE 'source:%'").fetchall()
    assert len(aliases) == 2 and all(row["product_id"] == ident for row in aliases)


@pytest.mark.asyncio
async def test_late_album_photo_appends_without_editorial_reset(runtime):
    store, _, bot = runtime
    await bot.handle(forward(1, origin=70, album="late", file_id="late-front"))
    due(store)
    await bot.flush_imports()
    product = store.products(admin=True)[0]
    store.patch_product(product["id"], {"title": "Edited title", "size": "XL", "price": 3000, "status": "available"})
    await bot.handle(forward(2, origin=71, album="late", file_id="late-back", caption=""))
    due(store)
    await bot.flush_imports()
    after = store.get_product(product["id"], admin=True)
    assert len(after["images"]) == 2
    assert (after["title"], after["size"], after["price"]) == ("Edited title", "XL", 3000)
    assert after["status"] == "available"
    with store.connect() as db:
        notices = [json.loads(row["payload"]) for row in db.execute("SELECT payload FROM outbox WHERE event_key LIKE 'import:album:900:late:%'")]
    assert any("Фотографии карточки обновлены" in item.get("text", "") for item in notices)
    with store.connect(write=True) as db:
        db.execute("UPDATE import_groups SET due_at=0 WHERE group_key LIKE 'source:%' OR group_key LIKE 'processed:%'")
    await bot.flush_imports()
    assert len(store.products(admin=True)) == 1


@pytest.mark.asyncio
async def test_legacy_deleted_album_recovers_with_exact_caption_and_file(runtime):
    store, _, bot = runtime
    caption = "Synthetic jacket\nЦена: 2400"
    store.add_import("album:900:legacy", 900, caption, "legacy-file")
    parsed = parse_post(caption)
    name = save_product_image(image_bytes(), store.config.data_dir / "media")
    ident = store.save_import("album:900:legacy", parsed, [name])
    store.delete_product(ident)
    await bot.handle(forward(10, origin=300, album="new-forward", file_id="legacy-file", caption=caption))
    due(store)
    await bot.flush_imports()
    assert len(store.products(admin=True)) == 1
    assert store.products(admin=True)[0]["id"] == ident


@pytest.mark.asyncio
async def test_inflight_import_cannot_undo_delete(runtime):
    store, _, bot = runtime
    await bot.handle(forward(1))
    due(store)
    await bot.flush_imports()
    ident = store.products(admin=True)[0]["id"]
    with store.connect() as db:
        group = dict(db.execute("SELECT * FROM import_groups WHERE group_key='channel:-123:10'").fetchone())
    store.delete_product(ident)
    with pytest.raises(ShopError, match="import_cancelled"):
        store.save_import(group["group_key"], parse_post(group["caption"]), ["a"*32], generation=group["created_at"])
    assert store.products(admin=True) == []


@pytest.mark.asyncio
async def test_media_failure_and_unexpected_import_do_not_poison_other_groups(runtime, caplog):
    store, telegram, bot = runtime
    telegram.failures["failed"] = TelegramError("telegram_file_unavailable")
    telegram.failures["unexpected"] = RuntimeError("SECRET must never be logged")
    for ident, file_id in enumerate(("failed", "unexpected", "healthy"), start=1):
        await bot.handle(forward(ident, origin=ident, file_id=file_id))
    due(store)
    await bot.flush_imports()
    assert len(store.products(admin=True)) == 1
    with store.connect() as db:
        failures = db.execute("SELECT payload FROM outbox WHERE event_key LIKE 'import-error:%'").fetchall()
    assert len(failures) == 2 and all("Не удалось добавить товар" in row["payload"] for row in failures)
    assert "SECRET" not in caplog.text
    assert "unexpected_error" in caplog.text


@pytest.mark.asyncio
async def test_slow_import_does_not_block_outbox_or_independent_group(runtime):
    store, telegram, bot = runtime
    blocked = asyncio.Event()
    release = asyncio.Event()
    healthy_saved = asyncio.Event()
    original_download = telegram.download
    async def download(file_id):
        if file_id == "blocked":
            blocked.set()
            await release.wait()
        return await original_download(file_id)
    telegram.download = download
    original_save = store.save_import
    def save(group_key, *args, **kwargs):
        result = original_save(group_key, *args, **kwargs)
        if group_key == "channel:-123:2":
            healthy_saved.set()
        return result
    store.save_import = save
    await bot.handle(forward(1, origin=1, file_id="blocked"))
    await bot.handle(forward(2, origin=2, file_id="healthy"))
    due(store)
    task = asyncio.create_task(bot.flush_imports())
    try:
        await asyncio.wait_for(blocked.wait(), 3)
        await asyncio.wait_for(healthy_saved.wait(), 3)
        await bot.flush_outbox()
        assert any(method == "sendRichMessage" for method, _, _ in telegram.calls)
        assert not task.done()
    finally:
        release.set()
        await task


@pytest.mark.asyncio
async def test_encoding_runs_off_event_loop(runtime, monkeypatch):
    import backend.bot as module
    store, _, bot = runtime
    started = threading.Event()
    release = threading.Event()
    encode = save_product_image
    def blocking_encode(*args, **kwargs):
        started.set()
        if not release.wait(5):
            raise RuntimeError("test encode gate timed out")
        return encode(*args, **kwargs)
    monkeypatch.setattr(module, "save_product_image", blocking_encode)
    await bot.handle(forward(1))
    due(store)
    task = asyncio.create_task(bot.flush_imports())
    try:
        assert await asyncio.to_thread(started.wait, 3)
        # Executing this coroutine before releasing the thread proves the event loop is free.
        await bot.flush_outbox()
        assert not task.done()
    finally:
        release.set()
        await task


@pytest.mark.asyncio
async def test_outbox_recipient_lanes_and_poison_job_isolation(runtime):
    store, telegram, bot = runtime
    blocked = asyncio.Event()
    release = asyncio.Event()
    independent = asyncio.Event()
    calls = []
    async def call(method, data=None, file=None, **kwargs):
        calls.append(data["chat_id"])
        if data["chat_id"] == 200:
            raise RuntimeError("private payload must not leak")
        if data["chat_id"] == 201 and not release.is_set():
            blocked.set()
            await release.wait()
        if data["chat_id"] == 202:
            independent.set()
        return {"message_id": len(calls)}
    telegram.call = call
    for index, recipient in enumerate((200, 201, 201, 202)):
        store.notify_text(f"synthetic:{index}", recipient, "Synthetic notification")
    task = asyncio.create_task(bot.flush_outbox())
    try:
        await asyncio.wait_for(blocked.wait(), 3)
        await asyncio.wait_for(independent.wait(), 3)
        assert calls.count(201) == 1
    finally:
        release.set()
        await task
    assert calls.count(201) == 2
    with store.connect() as db:
        failed = db.execute("SELECT attempts,last_error,delivered_at FROM outbox WHERE recipient=200").fetchone()
    assert failed["attempts"] == 1 and failed["last_error"] == "unexpected_error" and failed["delivered_at"] is None


@pytest.mark.asyncio
async def test_unexpected_update_notifies_admin_and_processes_next(runtime, caplog):
    store, _, bot = runtime
    original = store.add_import
    def broken(group, *args, **kwargs):
        if group == "channel:-123:1":
            raise RuntimeError("SECRET private error body")
        return original(group, *args, **kwargs)
    store.add_import = broken
    with store.connect(write=True) as db:
        for ident in (1, 2):
            db.execute("INSERT INTO bot_updates(id,payload) VALUES(?,?)", (ident, json.dumps(forward(ident, origin=ident))))
    await bot.process_updates()
    with store.connect() as db:
        assert db.execute("SELECT count(*) FROM bot_updates WHERE processed_at IS NOT NULL").fetchone()[0] == 2
        error = db.execute("SELECT payload FROM outbox WHERE event_key='update:1:error'").fetchone()
        assert error and "unexpected_error" in error["payload"]
        assert db.execute("SELECT count(*) FROM import_groups WHERE group_key='channel:-123:2'").fetchone()[0] == 1
    assert "SECRET" not in caplog.text


def test_failed_image_replacement_keeps_existing_files(runtime):
    store, _, _ = runtime
    directory = store.config.data_dir / "media"
    name = "a"*32
    save_product_image(image_bytes(), directory, name)
    before = (directory / f"{name}.webp").read_bytes()
    with pytest.raises(ShopError, match="invalid_image"):
        save_product_image(b"invalid bytes", directory, name)
    assert (directory / f"{name}.webp").read_bytes() == before
    assert (directory / f"{name}-thumb.webp").is_file()
    assert not list(directory.glob(".*"))


@pytest.mark.asyncio
async def test_album_arriving_during_download_retries_complete_snapshot(runtime):
    store, telegram, bot = runtime
    blocked = asyncio.Event()
    release = asyncio.Event()
    original = telegram.download
    async def download(file_id):
        if file_id == "snapshot-front" and not release.is_set():
            blocked.set()
            await release.wait()
        return await original(file_id)
    telegram.download = download
    await bot.handle(forward(1, origin=80, album="snapshot", file_id="snapshot-front"))
    due(store)
    task = asyncio.create_task(bot.flush_imports())
    try:
        await asyncio.wait_for(blocked.wait(), 3)
        await bot.handle(forward(2, origin=81, album="snapshot", file_id="snapshot-back", caption=""))
    finally:
        release.set()
        await task
    assert store.products(admin=True) == []
    due(store)
    await bot.flush_imports()
    assert len(store.products(admin=True)[0]["images"]) == 2


@pytest.mark.asyncio
async def test_explicit_retry_gets_new_ack_and_failure_notice(runtime):
    store, telegram, bot = runtime
    telegram.failures["retry-photo"] = TelegramError("telegram_file_unavailable")
    for update_id in (1, 2):
        await bot.handle(forward(update_id, file_id="retry-photo"))
        due(store)
        await bot.flush_imports()
    with store.connect() as db:
        assert db.execute("SELECT count(*) FROM outbox WHERE event_key LIKE 'import-received:%'").fetchone()[0] == 2
        assert db.execute("SELECT count(*) FROM outbox WHERE event_key LIKE 'import-error:%'").fetchone()[0] == 2
