"""Global pricing and public product links against an isolated migrated database."""
import hashlib
import hmac
import json
import time
from urllib.parse import urlencode

from fastapi.testclient import TestClient
import pytest

from backend.app import create_app
from backend.config import Config
from backend.pricing import discounted_price


TOKEN = "000000:synthetic-discount-test"


def auth(user_id=900):
    fields = {"auth_date": str(int(time.time())), "user": json.dumps({"id": user_id})}
    check = "\n".join(f"{key}={value}" for key, value in sorted(fields.items()))
    secret = hmac.new(b"WebAppData", TOKEN.encode(), hashlib.sha256).digest()
    fields["hash"] = hmac.new(secret, check.encode(), hashlib.sha256).hexdigest()
    return {"X-Telegram-Init-Data": urlencode(fields)}


@pytest.fixture
def shop(tmp_path):
    app = create_app(Config(token=TOKEN, data_dir=tmp_path, admin_ids=frozenset({900}),
        payment_bank="Synthetic", payment_card="0000", payment_recipient="Test"))
    with TestClient(app) as client:
        yield client, app.state.store


def item(store, price=10000, status="available"):
    with store.connect(write=True) as db:
        return db.execute("INSERT INTO products(title,price,status,images,created_at,updated_at) VALUES(?,?,?,?,?,?)",
            ("Synthetic jacket", price, status, '["synthetic"]', int(time.time()), int(time.time()))).lastrowid


def order_data(ident):
    return {"product_id": ident, "full_name": "Synthetic Person", "phone": "+79000000000",
        "city": "Synthetic city", "ozon_address": "Synthetic pickup point", "request_key": "synthetic-discount-key"}


def test_discount_non_compounding_new_items_and_reset(shop):
    client, store = shop
    ident = item(store)
    for percent, expected in [(0, 10000), (10, 9000), (20, 8000), (0, 10000)]:
        assert client.patch("/api/admin/discount", json={"percent": percent}, headers=auth()).json() == {"percent": percent}
        assert client.get("/api/admin/discount", headers=auth()).json() == {"percent": percent}
        public = client.get(f"/api/products/{ident}").json()
        assert (public["price"], public["original_price"], public["discount_percent"]) == (expected, 10000, percent)
        admin = client.get("/api/admin/products", headers=auth()).json()["products"][0]
        assert admin["price"] == 10000
        assert admin["effective_price"] == expected
        catalog = client.get("/api/catalog").json()
        assert catalog["products"][0]["price"] == expected
        assert catalog["settings"]["global_discount_percent"] == percent
    store.set_discount(20)
    new_id = item(store, 5000)
    assert store.get_product(new_id)["price"] == 4000
    with store.connect() as db:
        assert db.execute("SELECT price FROM products WHERE id=?", (ident,)).fetchone()[0] == 10000
    # A new Store/process reads persisted settings; there is no local discount cache.
    from backend.store import Store
    assert Store(store.config).discount() == 20


@pytest.mark.parametrize("percent", [-1, 101, 1.2, True, "10", None])
def test_discount_strict_validation(shop, percent):
    client, store = shop
    assert client.patch("/api/admin/discount", json={"percent": percent}, headers=auth()).status_code == 422
    assert store.discount() == 0


def test_discount_admin_authorization(shop):
    client, _ = shop
    for method in ("get", "patch"):
        kwargs = {"json": {"percent": 20}} if method == "patch" else {}
        assert getattr(client, method)("/api/admin/discount", **kwargs).status_code == 401
        assert getattr(client, method)("/api/admin/discount", headers=auth(101), **kwargs).status_code == 403


@pytest.mark.parametrize("percent,expected", [(10, 9000), (100, 0)])
def test_order_snapshots_discount_price_and_remains_immutable(shop, percent, expected):
    client, store = shop
    ident = item(store)
    store.set_discount(percent)
    response = client.post("/api/orders", json=order_data(ident), headers=auth(101))
    assert response.status_code == 200
    order = response.json()
    assert (order["product_price"], order["total"], order["delivery_fee"]) == (expected, expected + 400, 400)
    store.set_discount(0)
    retry = client.post("/api/orders", json=order_data(ident), headers=auth(101)).json()
    assert retry == order
    assert store.get_product(ident)["status"] == "reserved"
    assert store.orders(101)[0]["product_price"] == expected
    with store.connect() as db:
        payload = json.loads(db.execute("SELECT payload FROM outbox WHERE event_key=?", (f"order:{order['id']}:payment",)).fetchone()[0])
        assert "rich_message" in payload


@pytest.mark.parametrize("status,code", [("available", 200), ("reserved", 200), ("sold", 200), ("draft", 404), ("hidden", 404)])
def test_public_product_link_status(shop, status, code):
    client, store = shop
    ident = item(store, status=status)
    assert client.get(f"/api/products/{ident}").status_code == code
    assert client.get("/api/products/999999").status_code == 404
    with store.connect(write=True) as db:
        db.execute("UPDATE products SET deleted_at=? WHERE id=?", (int(time.time()), ident))
    assert client.get(f"/api/products/{ident}").status_code == 404


def test_rounding_to_rouble_half_up():
    assert discounted_price(1005, 10) == 905
    assert discounted_price(None, 10) is None


def test_empty_catalog_does_not_take_writer_lock(shop, monkeypatch):
    client, store = shop
    from contextlib import contextmanager
    connect = store.connect
    @contextmanager
    def only_read(write=False):
        assert not write, "Empty catalog GET attempted a write transaction"
        with connect(write=write) as db:
            yield db
    monkeypatch.setattr(store, "connect", only_read)
    response = client.get("/api/catalog")
    assert response.status_code == 200
    assert "app;dur=" in response.headers["Server-Timing"]
