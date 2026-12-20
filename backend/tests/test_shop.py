from concurrent.futures import ThreadPoolExecutor
import base64
import hashlib
import hmac
from io import BytesIO
import json
import time
from urllib.parse import urlencode

from fastapi.testclient import TestClient
from PIL import Image
import pytest

from backend.app import create_app
from backend.auth import AuthError, validate_init_data
from backend.bot import Bot
from backend.config import Config
from backend.media import save_receipt
from backend.parser import parse_post
from backend.rich import admin_order_rich, legacy_rich_message
from backend.store import ShopError

TOKEN = "000000:test-synthetic-not-valid"


def signed(user_id=101, age=0, **extra):
    fields = {"auth_date": str(int(time.time())-age), "user": json.dumps({"id": user_id, "username": "synthetic_user", "first_name": "Test"}), **extra}
    check = "\n".join(f"{key}={value}" for key, value in sorted(fields.items()))
    secret = hmac.new(b"WebAppData", TOKEN.encode(), hashlib.sha256).digest()
    return urlencode({**fields, "hash": hmac.new(secret, check.encode(), hashlib.sha256).hexdigest()})


@pytest.fixture
def setup(tmp_path):
    config = Config(token=TOKEN, data_dir=tmp_path, admin_ids=frozenset({900, 901}), payment_bank="Synthetic bank", payment_card="0000 0000 0000 0000", payment_recipient="Synthetic recipient")
    app = create_app(config)
    with TestClient(app) as client:
        yield client, app.state.store, config


def product(store, price=1200, status="available"):
    with store.connect(write=True) as db:
        return db.execute("INSERT INTO products(title,price,status,images,created_at,updated_at) VALUES(?,?,?, ?,?,?)", ("Synthetic <hoodie>", price, status, '["synthetic"]', int(time.time()), int(time.time()))).lastrowid


def data(product_id, key="synthetic-key-1"):
    return {"product_id": product_id, "full_name": "Synthetic Person", "phone": "+79000000000", "city": "Synthetic City", "ozon_address": "Synthetic Ozon pickup point", "request_key": key}


def headers(user_id=101):
    return {"X-Telegram-Init-Data": signed(user_id)}


def png():
    stream = BytesIO()
    Image.new("RGB", (10, 10), "white").save(stream, "PNG")
    return stream.getvalue()


def test_auth_valid():
    assert validate_init_data(signed(), TOKEN)["id"] == 101


@pytest.mark.parametrize("make_raw", [lambda: "", lambda: "bad", lambda: signed(age=3601), lambda: signed(age=-1), lambda: signed().replace("synthetic_user", "attacker"), lambda: signed()+"&auth_date=1"])
def test_auth_rejects_tampered_old_future_duplicates(make_raw):
    with pytest.raises(AuthError):
        validate_init_data(make_raw(), TOKEN)


@pytest.mark.parametrize("caption,price", [
    ("striped white - blue longsleeve\nпервые 2 часа скидка 25%, цена в каталоге бота указана с учетом скидки", None),
    ("Synthetic hoodie\nЦена: 2400", 2400), ("Synthetic sweater\n3 500 ₽", 3500),
    ("Synthetic jacket\n2000р", 2000), ("Synthetic jacket\n2000 руб.", 2000),
    ("Synthetic\nБыло 3000 ₽, сейчас 2000 ₽", None), ("Synthetic\nдоставка 400 руб", None),
    ("Synthetic\n25% скидка первые 2 часа", None), ("Synthetic 1200\nразмер: 48", None),
])
def test_parser_no_price_guess(caption, price):
    assert parse_post(caption)["price"] == price


def test_empty_catalog_no_secrets(setup):
    client, store, config = setup
    response = client.get("/api/catalog")
    assert response.status_code == 200
    assert response.json()["products"] == []
    assert "0000 0000" not in response.text
    assert response.json()["settings"]["delivery_fee"] == 400


def test_price_server_side_idempotency_reservation(setup):
    client, store, _ = setup
    ident = product(store)
    response = client.post("/api/orders", json=data(ident), headers=headers())
    assert response.status_code == 200
    order = response.json()
    assert (order["product_price"], order["delivery_fee"], order["total"]) == (1200, 400, 1600)
    assert client.post("/api/orders", json=data(ident), headers=headers()).json()["id"] == order["id"]
    assert client.post("/api/orders", json=data(ident, "different-request"), headers=headers(102)).status_code == 409
    assert client.get("/api/catalog").json()["products"] == []
    malicious = {**data(ident), "total": 1}
    assert client.post("/api/orders", json=malicious, headers=headers()).status_code == 422


def test_concurrent_single_inventory(setup):
    _, store, _ = setup
    ident = product(store)
    def buy(user):
        try:
            return store.create_order({"id": user}, data(ident))["id"]
        except ShopError:
            return None
    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(buy, range(200,206)))
    assert sum(item is not None for item in results) == 1


def test_missing_payment_blocks_orders(setup):
    client, store, config = setup
    config.payment_card = ""
    ident = product(store)
    assert client.post("/api/orders", json=data(ident), headers=headers()).status_code == 503
    assert store.get_product(ident)["status"] == "available"


def test_receipt_ownership_and_admin_decision(setup):
    client, store, _ = setup
    ident = product(store)
    order = client.post("/api/orders", json=data(ident), headers=headers()).json()
    endpoint = f"/api/orders/{order['id']}/receipt"
    assert client.post(endpoint, files={"file": ("test.png", png(), "image/png")}, headers=headers(102)).status_code == 404
    result = client.post(endpoint, files={"file": ("test.png", png(), "image/png")}, headers=headers())
    assert result.json()["status"] == "pending_payment"
    assert "receipt_path" not in result.json()
    assert client.get("/receipts/test.png").status_code == 404
    with pytest.raises(ShopError):
        store.decide(order["id"], "paid", 101)
    with pytest.raises(ShopError):
        store.decide(order["id"], "paid", 900, private=False)
    assert store.decide(order["id"], "paid", 900)["status"] == "paid"
    with pytest.raises(ShopError):
        store.decide(order["id"], "rejected", 901)
    assert store.get_product(ident, admin=True)["status"] == "sold"
    with store.connect() as db:
        assert db.execute("SELECT count(*) FROM outbox WHERE kind='admin_order'").fetchone()[0] == 2


def test_rejected_and_cancelled_release(setup):
    client, store, _ = setup
    ident = product(store)
    order = store.create_order({"id": 101}, data(ident))
    store.attach_receipt(order["id"], 101, "synthetic-only", "image/png")
    store.decide(order["id"], "rejected", 900)
    assert store.get_product(ident)["status"] == "available"
    order2 = store.create_order({"id": 101}, data(ident, "new-order-key"))
    assert client.post(f"/api/orders/{order2['id']}/cancel", headers=headers(102)).status_code == 404
    assert client.post(f"/api/orders/{order2['id']}/cancel", headers=headers()).json()["status"] == "cancelled"


def test_expiration(setup):
    _, store, _ = setup
    ident = product(store)
    order = store.create_order({"id":101}, data(ident))
    store.expire_orders(now=order["expires_at"]+1)
    assert store.get_order(order["id"])["status"] == "expired"
    assert store.get_product(ident)["status"] == "available"


def test_admin_guarded_patch_delete_and_drafts(setup):
    client, store, _ = setup
    ident = product(store, price=None, status="draft")
    assert client.get("/api/admin/products", headers=headers()).status_code == 403
    assert client.get("/api/admin/products").status_code == 401
    assert client.patch(f"/api/admin/products/{ident}", headers=headers(900), json={"status":"available"}).status_code == 400
    response = client.patch(f"/api/admin/products/{ident}", headers=headers(900), json={"price": 2400, "category": "Custom", "status":"available"})
    assert response.status_code == 200
    assert response.json()["category"] == "Custom"
    assert client.delete(f"/api/admin/products/{ident}", headers=headers()).status_code == 403
    assert client.delete(f"/api/admin/products/{ident}", headers=headers(900)).json() == {"ok": True}
    assert client.get("/api/admin/products", headers=headers(900)).json()["products"] == []
    assert client.get(f"/api/products/{ident}").status_code == 404


def test_receipt_validation_and_rich_escape(setup):
    _, store, config = setup
    with pytest.raises(ShopError):
        save_receipt(b"<script>bad</script>", config.data_dir / "receipts")
    with pytest.raises(ShopError):
        save_receipt(b"x" * (10*1024*1024+1), config.data_dir / "receipts")
    ident = product(store)
    order = store.create_order({"id":101,"username":"<attacker>"}, data(ident))
    rich = admin_order_rich(order)["html"]
    assert "<attacker>" not in rich and "&lt;attacker&gt;" in rich
    assert "&lt;hoodie&gt;" in rich


def test_corrupt_png_returns_400_and_preserves_order(setup):
    client, store, config = setup
    ident = product(store, price=2400)
    order = client.post("/api/orders", json=data(ident), headers=headers()).json()
    corrupt = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=")
    response = client.post(f"/api/orders/{order['id']}/receipt", headers=headers(), files={"file": ("corrupt.png", corrupt, "image/png")})
    assert response.status_code == 400
    assert response.json() == {"detail": "invalid_receipt_format"}
    stored = store.get_order(order["id"])
    assert stored["status"] == "awaiting_receipt"
    assert stored["receipt_path"] is None
    assert list((config.data_dir / "receipts").iterdir()) == []


class FakeTelegram:
    def __init__(self):
        self.calls = []
        self.fail = False
    async def call(self, method, data=None, file=None, field="document", mime=None):
        from backend.telegram import TelegramError
        self.calls.append((method, data, file))
        if self.fail:
            raise TelegramError("telegram_403")
        return {"message_id": 100}
    async def download(self, file_id):
        return png()


@pytest.mark.asyncio
async def test_outbox_retry_and_admin_delivery(setup):
    _, store, config = setup
    ident = product(store)
    order = store.create_order({"id":101}, data(ident))
    receipt_path, mime = save_receipt(png(), config.data_dir / "receipts")
    store.attach_receipt(order["id"], 101, receipt_path, mime)
    tg = FakeTelegram()
    bot = Bot(config, store, tg)
    tg.fail = True
    await bot.flush_outbox()
    with store.connect(write=True) as db:
        assert db.execute("SELECT count(*) FROM outbox WHERE delivered_at IS NULL AND attempts=1").fetchone()[0] == 6
        db.execute("UPDATE outbox SET next_attempt=0")
    tg.fail = False
    await bot.flush_outbox()
    assert sum(method == "sendDocument" for method,_,_ in tg.calls) == 4
    with store.connect() as db:
        assert db.execute("SELECT count(*) FROM admin_messages").fetchone()[0] == 2


@pytest.mark.asyncio
async def test_bot_only_admin_private_forward_import_and_receipt(setup):
    _, store, config = setup
    config.public_url = "https://example.test"
    tg = FakeTelegram()
    bot = Bot(config, store, tg)
    forwarded = {"update_id": 1, "message": {"message_id":1,"chat":{"type":"private","id":101},"from":{"id":101},"photo":[{"file_id":"synthetic"}],"forward_origin":{"type":"channel","chat":{"id":-123},"message_id":11},"caption":"Synthetic hoodie\n2400 ₽"}}
    await bot.handle(forwarded)
    with store.connect() as db:
        assert db.execute("SELECT count(*) FROM import_groups").fetchone()[0] == 0
    forwarded["message"]["chat"]["id"] = 900
    forwarded["message"]["from"]["id"] = 900
    await bot.handle(forwarded)
    with store.connect(write=True) as db:
        db.execute("UPDATE import_groups SET due_at=0")
    await bot.flush_imports()
    assert store.products(admin=True)[0]["status"] == "draft"
    assert store.products(admin=True)[0]["price"] == 2400
    with store.connect() as db:
        notice = json.loads(db.execute("SELECT payload FROM outbox WHERE event_key LIKE 'import:%'").fetchone()[0])
    html = notice["rich_message"]["html"]
    assert "<mark>Черновик" in html and "<table compact>" in html
    assert "/edit" not in html and "скидки" not in html
    assert 'type="web_app"' in html and 'url="https://example.test?admin=1&amp;product=' in html
    ident = product(store)
    order = store.create_order({"id":101}, data(ident))
    await bot.handle({"update_id":2,"message":{"message_id":2,"chat":{"type":"private","id":101},"from":{"id":101},"photo":[{"file_id":"receipt"}]}})
    assert store.get_order(order["id"])["status"] == "pending_payment"


@pytest.mark.asyncio
async def test_start_durable_real_rich_welcome_without_premature_payment_copy(setup):
    _, store, config = setup
    config.public_url = "https://example.test"
    calls = []
    class WelcomeTelegram(FakeTelegram):
        async def call(self, method, data=None, file=None, field="document", mime=None):
            calls.append((method, data, file, field, mime))
            return {"message_id": 100}
    bot = Bot(config, store, WelcomeTelegram())
    bot.welcome_asset = config.data_dir / "welcome.jpg"
    Image.new("RGB", (16, 9), "white").save(bot.welcome_asset, "JPEG")
    update = {"update_id": 777, "message": {"message_id": 777, "chat": {"type": "private", "id": 101}, "from": {"id": 101}, "text": "/start"}}
    await bot.handle(update)
    await bot.handle(update)
    with store.connect() as db:
        jobs = db.execute("SELECT * FROM outbox WHERE kind='welcome'").fetchall()
        assert len(jobs) == 1
        assert jobs[0]["event_key"] == "update:777:welcome"
    await bot.flush_outbox()
    assert len(calls) == 1
    method, payload, file, field, mime = calls[0]
    assert method == "sendRichMessage"
    assert file is None
    html = payload["rich_message"]["html"]
    assert '<img src="https://example.test/bot-cover.jpg"/>' in html
    assert '<tg-button type="web_app" url="https://example.test" style="primary">Открыть магазин</tg-button>' in html
    assert '<tg-button type="url" url="https://t.me/amersfortcreator">Связаться</tg-button>' in html
    assert "parse_mode" not in payload and "text" not in payload and "reply_markup" not in payload
    assert not any(word in json.dumps(payload, ensure_ascii=False).lower() for word in ("доставк", "чек", "оплат"))
    await bot.handle({**update, "update_id": 778, "message": {**update["message"], "text": "hello"}})
    await bot.flush_outbox()
    assert calls[-1][0] == "sendRichMessage"
    assert "<p><b>амерсфорт</b></p>" in calls[-1][1]["rich_message"]["html"]


@pytest.mark.asyncio
async def test_welcome_without_public_url_remains_real_rich(setup):
    _, store, config = setup
    tg = FakeTelegram()
    bot = Bot(config, store, tg)
    bot.welcome_asset = config.data_dir / "missing.jpg"
    await bot.handle({"update_id": 779, "message": {"message_id": 779, "chat": {"type": "private", "id": 101}, "from": {"id": 101}, "text": "/start"}})
    await bot.flush_outbox()
    assert tg.calls[0][0] == "sendRichMessage"
    html = tg.calls[0][1]["rich_message"]["html"]
    assert "<h1>амерсфорт</h1>" in html
    assert "<img" not in html


@pytest.mark.asyncio
async def test_telegram_photo_multipart_field_and_mime(setup):
    import httpx
    from backend.telegram import Telegram
    _, _, config = setup
    file = config.data_dir / "synthetic-welcome.jpg"
    Image.new("RGB", (16, 9), "white").save(file, "JPEG")
    requests = []
    def handler(request):
        requests.append(request)
        return httpx.Response(200, json={"ok": True, "result": {"message_id": 100}})
    telegram = Telegram(TOKEN)
    await telegram.client.aclose()
    telegram.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    try:
        await telegram.call("sendPhoto", {"chat_id": 101}, file, field="photo", mime="image/jpeg")
    finally:
        await telegram.close()
    assert len(requests) == 1
    assert b'name="photo"' in requests[0].content
    assert b"Content-Type: image/jpeg" in requests[0].content


def test_legacy_rich_converter_escapes_unknown_markup_preserves_buttons():
    converted = legacy_rich_message('<b>Готово</b>\n&lt;script&gt;evil&lt;/script&gt;<script>raw</script>', {
        "inline_keyboard": [[{"text": "Подтвердить", "callback_data": "confirm:9"}, {"text": "Отказать", "callback_data": "reject:9"}]]})["html"]
    assert "<script>" not in converted and "&lt;script&gt;" in converted
    assert 'type="callback_data" data="confirm:9" style="success"' in converted
    assert 'type="callback_data" data="reject:9" style="danger"' in converted
    assert '<tg-button-row align="center">' in converted


@pytest.mark.asyncio
async def test_payment_admin_decision_use_real_rich_and_private_receipt(setup):
    _, store, config = setup
    config.public_url = "https://example.test"
    product(store)  # An identically named item must not be confused with the ordered item.
    ident = product(store)
    order = store.create_order({"id": 101, "username": "synthetic_user"}, data(ident))
    path, mime = save_receipt(png(), config.data_dir / "receipts")
    store.attach_receipt(order["id"], 101, path, mime)
    tg = FakeTelegram()
    bot = Bot(config, store, tg)
    await bot.flush_outbox()
    assert all(method in {"sendRichMessage", "sendDocument"} for method, _, _ in tg.calls)
    messages = [payload for method, payload, _ in tg.calls if method == "sendRichMessage"]
    payment = next(payload["rich_message"]["html"] for payload in messages if "Скопировать карту" in payload["rich_message"]["html"])
    assert "<table compact>" in payment and "Доставка Ozon" in payment and "400 ₽" in payment and "1 600 ₽" in payment
    assert 'type="copy_text" text="0000 0000 0000 0000"' in payment
    assert f'type="callback_data" data="receipt:{order["id"]}"' in payment
    assert '<tg-time unix="' in payment and 'type="web_app"' in payment
    admin = next(payload["rich_message"]["html"] for payload in messages if "Проверить оплату" in payload["rich_message"]["html"])
    assert f'url="https://example.test?product={ident}"' in admin and 'Открыть вещь' in admin
    assert "<details open><summary>Доставка Ozon</summary>" in admin
    assert 'href="tel:+79000000000"' in admin
    assert f'data="confirm:{order["id"]}" style="success"' in admin
    assert f'data="reject:{order["id"]}" style="danger"' in admin
    assert all("parse_mode" not in payload and "text" not in payload for payload in messages)
    assert all("receipts/" not in payload["rich_message"]["html"] for payload in messages)
    await bot.callback(10, {"id": "fake-callback", "from": {"id": 101}, "message": {"chat": {"type": "private", "id": 101}}, "data": f"confirm:{order['id']}"})
    assert store.get_order(order["id"])["status"] == "pending_payment"
    await bot.callback(11, {"id": "fake-admin-callback", "from": {"id": 900}, "message": {"chat": {"type": "private", "id": 900}}, "data": f"confirm:{order['id']}"})
    assert store.get_order(order["id"])["status"] == "paid"
    await bot.flush_outbox()
    edits = [payload for method, payload, _ in tg.calls if method == "editMessageText"]
    assert len(edits) == 2
    assert all("rich_message" in payload and "text" not in payload and "parse_mode" not in payload for payload in edits)
    assert all(f'url="https://example.test?product={ident}"' in payload['rich_message']['html'] for payload in edits)
    assert all("Оплата подтверждена" in payload["rich_message"]["html"] and 'type="callback_data"' not in payload["rich_message"]["html"] for payload in edits)
    assert "&lt;hoodie&gt;" in admin_order_rich(store.get_order(order["id"]))["html"]


@pytest.mark.asyncio
@pytest.mark.parametrize("error_code,description,expected", [
    (404, "Not Found", "rich_messages_unsupported"),
    (400, "Bad Request: rich messages are not supported", "rich_messages_unsupported"),
    (400, "Bad Request: can't parse rich message HTML", "telegram_400"),
])
async def test_rich_api_errors_are_explicit_never_downgraded(setup, error_code, description, expected):
    import httpx
    from backend.telegram import Telegram
    _, store, config = setup
    config.public_url = "https://example.test"
    requests = []
    def handler(request):
        requests.append(request)
        return httpx.Response(error_code, json={"ok": False, "error_code": error_code, "description": description})
    telegram = Telegram(TOKEN)
    await telegram.client.aclose()
    telegram.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    bot = Bot(config, store, telegram)
    await bot.handle({"update_id": 800, "message": {"message_id": 800, "chat": {"type": "private", "id": 101}, "from": {"id": 101}, "text": "/start"}})
    try:
        await bot.flush_outbox()
    finally:
        await telegram.close()
    assert len(requests) == 1 and requests[0].url.path.endswith("/sendRichMessage")
    with store.connect() as db:
        job = db.execute("SELECT * FROM outbox WHERE kind='welcome'").fetchone()
    assert job["last_error"] == expected
    assert job["delivered_at"] is None and job["attempts"] == 1


def test_categories_persist_empty_normalize_and_duplicate(setup):
    client, store, _ = setup
    assert client.get("/api/admin/categories").status_code == 401
    assert client.get("/api/admin/categories", headers=headers()).status_code == 403
    assert client.post("/api/admin/categories", headers=headers(), json={"name": "Denied"}).status_code == 403
    created = client.post("/api/admin/categories", headers=headers(900), json={"name": "  Denim\u00a0 pants  "})
    assert created.status_code == 200
    category = created.json()
    assert category["name"] == "Denim pants" and category["product_count"] == 0
    assert "Denim pants" in client.get("/api/catalog").json()["categories"]
    duplicate = client.post("/api/admin/categories", headers=headers(900), json={"name": "ＤＥＮＩＭ  ＰＡＮＴＳ"})
    assert duplicate.status_code == 409 and duplicate.json()["detail"] == "category_exists"
    assert any(item["id"] == category["id"] for item in client.get("/api/admin/categories", headers=headers(900)).json()["categories"])
    response = client.request("DELETE", f"/api/admin/categories/{category['id']}", headers=headers(900), json={})
    assert response.json() == {"ok": True}
    assert "Denim pants" not in client.get("/api/catalog").json()["categories"]


@pytest.mark.parametrize("name", ["", "   ", "abc\n", "a\tb", "a\x00b", "a\u200bb", "x"*101])
def test_category_invalid_name_rejected(setup, name):
    client, _, _ = setup
    response = client.post("/api/admin/categories", headers=headers(900), json={"name": name})
    assert response.status_code == 400
    assert response.json() == {"detail": "invalid_category_name"}


def test_category_rename_reassign_and_delete_atomic_with_active_orders(setup):
    client, store, _ = setup
    source = store.create_category("Synthetic collection")
    target = store.create_category("Destination")
    ident = product(store)
    store.patch_product(ident, {"category": source["name"]})
    order = store.create_order({"id":101}, data(ident))
    rename = client.patch(f"/api/admin/categories/{source['id']}", headers=headers(900), json={"name": " Renamed  Collection "})
    assert rename.status_code == 200 and rename.json()["product_count"] == 1
    assert store.get_product(ident, admin=True)["category"] == "Renamed Collection"
    assert store.get_product(ident, admin=True)["status"] == "reserved"
    duplicate = client.patch(f"/api/admin/categories/{source['id']}", headers=headers(900), json={"name": "destination"})
    assert duplicate.status_code == 409
    assert store.get_product(ident, admin=True)["category"] == "Renamed Collection"
    endpoint = f"/api/admin/categories/{source['id']}"
    assert client.request("DELETE", endpoint, headers=headers(900), json={}).status_code == 409
    assert client.request("DELETE", endpoint, headers=headers(900), json={"move_to_id": source["id"]}).status_code == 400
    assert client.request("DELETE", endpoint, headers=headers(900), json={"move_to_id": 999999}).status_code == 404
    assert store.category(source["id"])["product_count"] == 1
    assert client.request("DELETE", endpoint, headers=headers(900), json={"move_to_id": target["id"]}).json() == {"ok": True}
    assert store.get_product(ident, admin=True)["category"] == target["name"]
    assert store.get_order(order["id"])["status"] == "awaiting_receipt"
    assert store.category(target["id"])["product_count"] == 1


def test_legacy_product_category_edit_ensures_persistent_category(setup):
    client, store, _ = setup
    ident = product(store, status="draft")
    response = client.patch(f"/api/admin/products/{ident}", headers=headers(900), json={"category": "  New   category "})
    assert response.status_code == 200 and response.json()["category"] == "New category"
    category = next(item for item in store.categories() if item["name"] == "New category")
    assert category["product_count"] == 1
    assert "New category" in client.get("/api/catalog").json()["categories"]


def test_category_migration_preserves_0001_data_and_does_not_reseed(tmp_path):
    from alembic import command
    from alembic.config import Config as AlembicConfig
    from pathlib import Path
    from backend.store import Store
    config = Config(token=TOKEN, data_dir=tmp_path)
    store = Store(config)
    migration = AlembicConfig()
    migration.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "migrations"))
    migration.set_main_option("sqlalchemy.url", f"sqlite:///{config.database.as_posix()}")
    command.upgrade(migration, "0001")
    with store.connect(write=True) as db:
        assert db.execute("SELECT count(*) FROM sqlite_master WHERE name='categories'").fetchone()[0] == 0
        for index, category in enumerate(("  Custom\u00a0 Category ", "ＣＵＳＴＯＭ Category")):
            db.execute("INSERT INTO products(title,category,price,images,created_at,updated_at) VALUES(?,?,?,?,?,?)", (f"Synthetic {index}", category, 2400, '["synthetic"]', 1, 1))
    store.migrate()
    categories = store.categories()
    custom = next(item for item in categories if item["name"] == "Custom Category")
    assert custom["product_count"] == 2
    with store.connect() as db:
        rows = db.execute("SELECT category,price,images FROM products").fetchall()
        assert all(row["category"] == "Custom Category" and row["price"] == 2400 and row["images"] == '["synthetic"]' for row in rows)
        assert db.execute("SELECT version_num FROM alembic_version").fetchone()[0] == "0002"
    default = next(item for item in categories if item["name"] == "Верхняя одежда")
    store.delete_category(default["id"])
    store.migrate()
    assert all(item["name"] != "Верхняя одежда" for item in store.categories())
    transient = store.create_category("Transient")
    store.delete_category(transient["id"])
    assert store.create_category("Next category")["id"] > transient["id"]


def test_admin_image_upload_guard_and_product_photo_edit(setup):
    client, store, config = setup
    upload = {"file": ("synthetic.png", png(), "image/png")}
    assert client.post("/api/admin/images", files=upload).status_code == 401
    assert client.post("/api/admin/images", files=upload, headers=headers()).status_code == 403
    assert list((config.data_dir / "media").iterdir()) == []
    response = client.post("/api/admin/images", files=upload, headers=headers(900))
    assert response.status_code == 200
    images = response.json()
    assert images["image"].startswith("/media/") and images["image"].endswith(".webp")
    assert images["thumbnail"] == images["image"].replace(".webp", "-thumb.webp")
    assert client.get(images["image"]).headers["content-type"] == "image/webp"
    with Image.open(BytesIO(client.get(images["image"]).content)) as optimized:
        assert optimized.format == "WEBP"
    second = client.post("/api/admin/images", files=upload, headers=headers(901)).json()
    ident = product(store, price=2400, status="draft")
    endpoint = f"/api/admin/products/{ident}"
    result = client.patch(endpoint, headers=headers(900), json={"title": "Updated", "images": [images["image"], second["image"]], "status": "available"})
    assert result.status_code == 200 and result.json()["images"] == [images["image"], second["image"]]
    result = client.patch(endpoint, headers=headers(900), json={"images": [second["image"], images["image"]]})
    assert result.status_code == 200 and result.json()["images"][0] == second["image"]
    invalid = client.patch(endpoint, headers=headers(900), json={"title": "Must not save", "images": []})
    assert invalid.status_code == 400 and invalid.json()["detail"] == "price_and_photo_required"
    assert store.get_product(ident)["title"] == "Updated"
    result = client.patch(endpoint, headers=headers(900), json={"status": "draft", "images": []})
    assert result.status_code == 200 and result.json()["images"] == []
    assert client.get(images["image"]).status_code == 200


@pytest.mark.parametrize("url,code", [
    ("https://example.test/image.webp", 400), ("/receipts/private.png", 400),
    ("/media/../receipts/private.webp", 400), ("/media/" + "a"*32 + "-thumb.webp", 400),
    ("/media/" + "a"*32 + ".webp", 404), ("/media/synthetic.webp", 400),
])
def test_product_images_reject_foreign_private_traversal_missing(setup, url, code):
    client, store, _ = setup
    ident = product(store, status="draft")
    response = client.patch(f"/api/admin/products/{ident}", headers=headers(900), json={"category": "Must not create", "images": [url]})
    assert response.status_code == code
    assert all(item["name"] != "Must not create" for item in store.categories())
    assert store.get_product(ident, admin=True)["images"] == ["/media/synthetic.webp"]


@pytest.mark.parametrize("format", ["JPEG", "PNG", "WEBP"])
def test_admin_product_image_formats_and_maximum(setup, format):
    client, _, config = setup
    stream = BytesIO()
    Image.new("RGB", (32, 48), "white").save(stream, format)
    response = client.post("/api/admin/images", headers=headers(900), files={"file": ("synthetic", stream.getvalue(), "application/octet-stream")})
    assert response.status_code == 200
    assert len(list((config.data_dir / "media").glob("*.webp"))) == 2


def test_admin_image_rejects_invalid_and_oversized_data(setup):
    client, store, config = setup
    gif = BytesIO()
    Image.new("RGB", (4, 4), "white").save(gif, "GIF")
    for content in (b"<script>not an image</script>", b"%PDF-1.7", gif.getvalue()):
        response = client.post("/api/admin/images", headers=headers(900), files={"file": ("synthetic.png", content, "image/png")})
        assert response.status_code == 400 and response.json()["detail"] == "invalid_image"
    response = client.post("/api/admin/images", headers=headers(900), files={"file": ("large.png", b"x"*(10*1024*1024+1), "image/png")})
    assert response.status_code == 413
    assert list((config.data_dir / "media").iterdir()) == []
    ident = product(store, status="draft")
    response = client.patch(f"/api/admin/products/{ident}", headers=headers(900), json={"images": ["/media/"+"a"*32+".webp"]*13})
    assert response.status_code == 422


def test_admin_can_clear_draft_price_but_cannot_publish_without_price(setup):
    client, store, _ = setup
    ident = product(store, price=2400, status="draft")
    endpoint = f"/api/admin/products/{ident}"
    cleared = client.patch(endpoint, headers=headers(900), json={"price": None})
    assert cleared.status_code == 200 and cleared.json()["price"] is None
    assert client.patch(endpoint, headers=headers(900), json={"status": "available"}).status_code == 400
    assert store.get_product(ident, admin=True)["status"] == "draft"
    assert client.patch(endpoint, headers=headers(900), json={"status": "available", "price": 2400}).status_code == 200
    assert client.patch(endpoint, headers=headers(900), json={"price": None}).status_code == 400
    assert store.get_product(ident)["price"] == 2400
    hidden = client.patch(endpoint, headers=headers(900), json={"status": "hidden", "price": None})
    assert hidden.status_code == 200 and hidden.json()["price"] is None
    assert client.patch(endpoint, headers=headers(900), json={"title": None}).status_code == 400

@pytest.mark.asyncio
async def test_import_entry_and_repeated_forward_have_feedback(setup):
    _, store, config = setup
    config.public_url = 'https://example.test'
    bot = Bot(config, store, FakeTelegram())
    await bot.handle({'update_id': 700, 'message': {'message_id': 700, 'chat': {'type':'private','id':900}, 'from':{'id':900}, 'text':'/start import'}})
    with store.connect() as db:
        payload = json.loads(db.execute("SELECT payload FROM outbox WHERE event_key='update:700:reply'").fetchone()[0])
    assert 'Отправьте сюда фото' in payload['text']
    forwarded = {'update_id':701,'message':{'message_id':701,'chat':{'type':'private','id':900},'from':{'id':900},'photo':[{'file_id':'synthetic'}],'forward_origin':{'type':'channel','chat':{'id':-123},'message_id':99},'caption':'Synthetic hoodie\n2400 ₽'}}
    await bot.handle(forwarded)
    with store.connect(write=True) as db:
        assert db.execute("SELECT count(*) FROM outbox WHERE event_key LIKE 'import-received:%'").fetchone()[0] == 1
        db.execute('UPDATE import_groups SET due_at=0')
    await bot.flush_imports()
    forwarded['update_id'] = 702
    await bot.handle(forwarded)
    with store.connect() as db:
        payload = json.loads(db.execute("SELECT payload FROM outbox WHERE event_key='import-duplicate-update:702'").fetchone()[0])
        assert db.execute('SELECT count(*) FROM products').fetchone()[0] == 1
    assert 'уже есть' in payload['text']
    assert '?admin=1&product=' in payload['reply_markup']['inline_keyboard'][0][0]['web_app']['url']
