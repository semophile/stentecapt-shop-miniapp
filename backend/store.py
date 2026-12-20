from contextlib import contextmanager
import json
from pathlib import Path
import re
import sqlite3
import time

from .config import Config
from .categories import normalize_category_name
from .pricing import discounted_price


class ShopError(ValueError):
    def __init__(self, code: str, status: int = 400):
        self.code, self.status = code, status
        super().__init__(code)


class Store:
    def __init__(self, config: Config):
        self.config = config
        config.data_dir.mkdir(parents=True, exist_ok=True)
        for folder in ("media", "receipts"):
            (config.data_dir / folder).mkdir(exist_ok=True)

    def migrate(self):
        from alembic import command
        from alembic.config import Config as AlembicConfig
        config = AlembicConfig()
        config.set_main_option("script_location", str(Path(__file__).parent / "migrations"))
        config.set_main_option("sqlalchemy.url", f"sqlite:///{self.config.database.as_posix()}")
        command.upgrade(config, "head")
        with self.connect() as conn:
            conn.execute("PRAGMA journal_mode=WAL")
        try:
            self.config.database.chmod(0o600)
            (self.config.data_dir / "receipts").chmod(0o700)
        except OSError:
            pass

    @contextmanager
    def connect(self, write=False):
        conn = sqlite3.connect(self.config.database, timeout=30)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA synchronous=FULL")
        try:
            if write:
                conn.execute("BEGIN IMMEDIATE")
            yield conn
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.close()

    def payment(self, conn=None):
        if conn is None:
            with self.connect() as db:
                return self.payment(db)
        stored = {r["key"]: r["value"] for r in conn.execute("SELECT key,value FROM settings WHERE key LIKE 'payment_%'")}
        return {key: stored.get(f"payment_{key}", getattr(self.config, f"payment_{key}")) for key in ("bank", "card", "recipient")}

    def discount(self, conn=None):
        if conn is None:
            with self.connect() as db:
                return self.discount(db)
        row = conn.execute("SELECT value FROM settings WHERE key='global_discount_percent'").fetchone()
        return int(row["value"]) if row else 0

    def set_discount(self, percent):
        if type(percent) is not int or not 0 <= percent <= 100:
            raise ShopError("invalid_discount")
        with self.connect(write=True) as db:
            db.execute("INSERT INTO settings(key,value) VALUES('global_discount_percent',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (str(percent),))
        return {"percent": percent}

    def settings(self, conn=None):
        if conn is None:
            with self.connect() as db:
                return self.settings(db)
        return {"delivery_fee": 400, "payment_configured": all(self.payment(conn).values()),
                "owner_username": self.config.owner_username, "bot_username": self.config.bot_username,
                "reservation_minutes": 30, "global_discount_percent": self.discount(conn)}

    @staticmethod
    def _category_name(value):
        try:
            return normalize_category_name(value)
        except ValueError:
            raise ShopError("invalid_category_name") from None

    def _ensure_category(self, db, value):
        name, key = self._category_name(value)
        row = db.execute("SELECT * FROM categories WHERE name_key=?", (key,)).fetchone()
        if row:
            return row["name"]
        now = int(time.time())
        db.execute("INSERT INTO categories(name,name_key,created_at,updated_at) VALUES(?,?,?,?)", (name, key, now, now))
        return name

    def categories(self):
        with self.connect() as db:
            return [dict(row) for row in db.execute("""SELECT c.id,c.name,count(p.id) AS product_count FROM categories c
                LEFT JOIN products p ON p.category=c.name AND p.deleted_at IS NULL GROUP BY c.id ORDER BY c.id""")]

    def category(self, category_id):
        for category in self.categories():
            if category["id"] == category_id:
                return category
        raise ShopError("category_not_found", 404)

    def create_category(self, value):
        name, key = self._category_name(value)
        with self.connect(write=True) as db:
            if db.execute("SELECT id FROM categories WHERE name_key=?", (key,)).fetchone():
                raise ShopError("category_exists", 409)
            now = int(time.time())
            cursor = db.execute("INSERT INTO categories(name,name_key,created_at,updated_at) VALUES(?,?,?,?)", (name, key, now, now))
            category_id = cursor.lastrowid
        return self.category(category_id)

    def rename_category(self, category_id, value):
        name, key = self._category_name(value)
        with self.connect(write=True) as db:
            row = db.execute("SELECT * FROM categories WHERE id=?", (category_id,)).fetchone()
            if not row:
                raise ShopError("category_not_found", 404)
            if db.execute("SELECT id FROM categories WHERE name_key=? AND id!=?", (key, category_id)).fetchone():
                raise ShopError("category_exists", 409)
            now = int(time.time())
            db.execute("UPDATE categories SET name=?,name_key=?,updated_at=? WHERE id=?", (name, key, now, category_id))
            db.execute("UPDATE products SET category=?,updated_at=? WHERE category=? AND deleted_at IS NULL", (name, now, row["name"]))
        return self.category(category_id)

    def delete_category(self, category_id, move_to_id=None):
        with self.connect(write=True) as db:
            row = db.execute("SELECT * FROM categories WHERE id=?", (category_id,)).fetchone()
            if not row:
                raise ShopError("category_not_found", 404)
            target = None
            if move_to_id is not None:
                if move_to_id == category_id:
                    raise ShopError("invalid_category_target")
                target = db.execute("SELECT * FROM categories WHERE id=?", (move_to_id,)).fetchone()
                if not target:
                    raise ShopError("category_target_not_found", 404)
            count = db.execute("SELECT count(*) FROM products WHERE category=? AND deleted_at IS NULL", (row["name"],)).fetchone()[0]
            if count and not target:
                raise ShopError("category_in_use", 409)
            if target:
                db.execute("UPDATE products SET category=?,updated_at=? WHERE category=? AND deleted_at IS NULL", (target["name"], int(time.time()), row["name"]))
            db.execute("DELETE FROM categories WHERE id=?", (category_id,))

    def _product_image_names(self, images):
        if not isinstance(images, list) or len(images) > 12 or any(not isinstance(value, str) for value in images) or len(set(images)) != len(images):
            raise ShopError("invalid_images")
        names = []
        media_dir = (self.config.data_dir / "media").resolve()
        for value in images:
            match = re.fullmatch(r"/media/([a-f0-9]{32})\.webp", value) if isinstance(value, str) else None
            if not match:
                raise ShopError("invalid_image_url")
            name = match.group(1)
            for suffix in (".webp", "-thumb.webp"):
                path = media_dir / f"{name}{suffix}"
                if not path.is_file() or path.is_symlink() or path.resolve().parent != media_dir:
                    raise ShopError("image_not_found", 404)
            names.append(name)
        return names

    @staticmethod
    def product(row, discount_percent=0, admin=False):
        result = dict(row)
        result["original_price"] = result["price"]
        result["discount_percent"] = discount_percent
        result["effective_price"] = discounted_price(result["price"], discount_percent)
        if not admin:
            result["price"] = result["effective_price"]
        media = json.loads(result.pop("images"))
        result["images"] = [f"/media/{name}.webp" for name in media]
        result["thumbnails"] = [f"/media/{name}-thumb.webp" for name in media]
        result.pop("source_key", None)
        return result

    @staticmethod
    def order(row):
        result = dict(row)
        result["payment"] = json.loads(result["payment"])
        for field in ("receipt_path", "receipt_mime", "request_key"):
            result.pop(field, None)
        result["has_receipt"] = bool(row["receipt_path"])
        return result

    def products(self, admin=False):
        with self.connect() as db:
            rows = db.execute("SELECT * FROM products WHERE deleted_at IS NULL" + ("" if admin else " AND status='available'") + " ORDER BY created_at DESC,id DESC").fetchall()
            percent = self.discount(db)
        return [self.product(row, percent, admin=admin) for row in rows]

    def catalog(self):
        with self.connect() as db:
            # One read transaction supplies a consistent price/discount snapshot.
            db.execute("BEGIN")
            rows = db.execute("SELECT * FROM products WHERE deleted_at IS NULL AND status='available' ORDER BY created_at DESC,id DESC").fetchall()
            settings = self.settings(db)
            categories = [row["name"] for row in db.execute("SELECT name FROM categories ORDER BY id")]
        return {"products": [self.product(row, settings["global_discount_percent"]) for row in rows], "categories": categories, "settings": settings}

    def get_product(self, product_id, admin=False):
        with self.connect() as db:
            row = db.execute("SELECT * FROM products WHERE id=?", (product_id,)).fetchone()
            percent = self.discount(db)
        if row is None or row["deleted_at"] or (not admin and row["status"] not in {"available", "reserved", "sold"}):
            raise ShopError("product_not_found", 404)
        return self.product(row, percent, admin=admin)

    def patch_product(self, product_id, values):
        values = dict(values)
        allowed = {"title", "description", "category", "size", "measurements", "price", "status", "images"}
        if set(values) - allowed:
            raise ShopError("invalid_fields")
        if "price" in values and values["price"] is not None and (type(values["price"]) is not int or not 1 <= values["price"] <= 10000000):
            raise ShopError("invalid_price")
        if "status" in values and values["status"] not in {"draft", "available", "hidden"}:
            raise ShopError("invalid_status")
        for field in ("title", "category"):
            if field in values and not values[field].strip():
                raise ShopError("invalid_fields")
        if "images" in values:
            values["images"] = json.dumps(self._product_image_names(values["images"]))
        with self.connect(write=True) as db:
            row = db.execute("SELECT * FROM products WHERE id=?", (product_id,)).fetchone()
            if not row or row["deleted_at"]:
                raise ShopError("product_not_found", 404)
            if row["status"] in {"reserved", "sold"}:
                raise ShopError("product_has_active_order", 409)
            if values.get("status", row["status"]) == "available" and (not values.get("price", row["price"]) or not json.loads(values.get("images", row["images"]))):
                raise ShopError("price_and_photo_required")
            if "category" in values:
                values["category"] = self._ensure_category(db, values["category"])
            if values:
                fields = ",".join(f"{key}=?" for key in values)
                db.execute(f"UPDATE products SET {fields},updated_at=? WHERE id=?", (*values.values(), int(time.time()), product_id))
        return self.get_product(product_id, admin=True)

    def delete_product(self, product_id):
        with self.connect(write=True) as db:
            row = db.execute("SELECT * FROM products WHERE id=? AND deleted_at IS NULL", (product_id,)).fetchone()
            if not row:
                raise ShopError("product_not_found", 404)
            if row["status"] == "reserved":
                raise ShopError("product_has_active_order", 409)
            db.execute("UPDATE products SET status='hidden',deleted_at=?,updated_at=? WHERE id=?", (int(time.time()), int(time.time()), product_id))
            # Invalidate in-flight album snapshots. A new forward explicitly schedules a new generation.
            groups = db.execute("SELECT group_key FROM import_groups WHERE product_id=? AND group_key NOT LIKE 'source:%' AND group_key NOT LIKE 'processed:%'", (product_id,)).fetchall()
            db.execute("UPDATE import_groups SET due_at=?,created_at=? WHERE product_id=?", (time.time()+315360000, time.time(), product_id))
            for group in groups:
                key = group["group_key"]
                db.execute("UPDATE outbox SET delivered_at=?,last_error='superseded_by_delete' WHERE delivered_at IS NULL AND (event_key=? OR event_key LIKE ?)", (int(time.time()), f"import:{key}", f"import:{key}:%"))

    @staticmethod
    def queue(db, event_key, kind, recipient, payload):
        db.execute("INSERT OR IGNORE INTO outbox(event_key,kind,recipient,payload) VALUES(?,?,?,?)", (event_key, kind, recipient, json.dumps(payload, ensure_ascii=False)))

    def notify_text(self, key, recipient, text, reply_markup=None):
        with self.connect(write=True) as db:
            self.queue(db, key, "message", recipient, {"text": text, "reply_markup": reply_markup})

    def create_order(self, user, data):
        now = int(time.time())
        with self.connect(write=True) as db:
            existing = db.execute("SELECT * FROM orders WHERE user_id=? AND request_key=?", (user["id"], data["request_key"])).fetchone()
            if existing:
                if existing["product_id"] != data["product_id"]:
                    raise ShopError("idempotency_conflict", 409)
                return self.order(existing)
            payment = self.payment(db)
            if not all(payment.values()):
                raise ShopError("payment_not_configured", 503)
            self.expire_orders(db, now)
            if db.execute("SELECT count(*) FROM orders WHERE user_id=? AND status IN ('awaiting_receipt','pending_payment')", (user["id"],)).fetchone()[0] >= 3:
                raise ShopError("too_many_active_orders", 429)
            product = db.execute("SELECT * FROM products WHERE id=?", (data["product_id"],)).fetchone()
            if not product or product["deleted_at"] or product["status"] != "available" or not product["price"]:
                raise ShopError("product_unavailable", 409)
            price = discounted_price(product["price"], self.discount(db))
            db.execute("UPDATE products SET status='reserved',updated_at=? WHERE id=? AND status='available'", (now, product["id"]))
            fields = ("full_name", "phone", "city", "ozon_address", "email")
            cur = db.execute("""INSERT INTO orders(user_id,username,request_key,product_id,product_title,product_size,product_price,total,payment,
                full_name,phone,city,ozon_address,email,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (user["id"], user.get("username", ""), data["request_key"], product["id"], product["title"], product["size"], price, price + 400,
                 json.dumps(payment, ensure_ascii=False), *(data.get(field, "") for field in fields), now, now, now+1800))
            order_id = cur.lastrowid
            from .rich import payment_rich
            row = db.execute("SELECT * FROM orders WHERE id=?", (order_id,)).fetchone()
            self.queue(db, f"order:{order_id}:payment", "message", user["id"], {"rich_message": payment_rich(dict(row), self.config.public_url)})
            return self.order(row)

    def orders(self, user_id):
        with self.connect() as db:
            return [self.order(row) for row in db.execute("SELECT * FROM orders WHERE user_id=? ORDER BY created_at DESC,id DESC LIMIT 100", (user_id,))]

    def get_order(self, order_id, user_id=None):
        with self.connect() as db:
            row = db.execute("SELECT * FROM orders WHERE id=?" + (" AND user_id=?" if user_id is not None else ""), (order_id, user_id) if user_id is not None else (order_id,)).fetchone()
        if not row:
            raise ShopError("order_not_found", 404)
        return dict(row)

    def attach_receipt(self, order_id, user_id, path, mime):
        now = int(time.time())
        with self.connect(write=True) as db:
            row = db.execute("SELECT * FROM orders WHERE id=? AND user_id=?", (order_id, user_id)).fetchone()
            if not row:
                raise ShopError("order_not_found", 404)
            if row["status"] == "pending_payment":
                return self.order(row)
            if row["status"] != "awaiting_receipt" or row["expires_at"] <= now:
                raise ShopError("order_not_awaiting_receipt", 409)
            db.execute("UPDATE orders SET receipt_path=?,receipt_mime=?,status='pending_payment',updated_at=? WHERE id=?", (path, mime, now, order_id))
            for admin_id in self.config.admin_ids:
                self.queue(db, f"order:{order_id}:receipt-file:{admin_id}", "admin_receipt", admin_id, {"order_id": order_id})
                self.queue(db, f"order:{order_id}:receipt:{admin_id}", "admin_order", admin_id, {"order_id": order_id})
            self.queue(db, f"order:{order_id}:receipt:buyer", "message", user_id, {"text": f"🧾 <b>Чек по заявке №{order_id} получен.</b>\nВладелец проверит оплату и напишет вам. До проверки платёж не считается подтверждённым."})
            return self.order(db.execute("SELECT * FROM orders WHERE id=?", (order_id,)).fetchone())

    def decide(self, order_id, decision, actor_id, private=True, buyer=False):
        if buyer:
            if decision != "cancelled":
                raise ShopError("forbidden", 403)
        elif actor_id not in self.config.admin_ids or not private:
            raise ShopError("forbidden", 403)
        now = int(time.time())
        with self.connect(write=True) as db:
            row = db.execute("SELECT * FROM orders WHERE id=?", (order_id,)).fetchone()
            if not row or (buyer and row["user_id"] != actor_id):
                raise ShopError("order_not_found", 404)
            if row["status"] == decision:
                return self.order(row)
            valid = row["status"] == "pending_payment" if decision in {"paid", "rejected"} else row["status"] == "awaiting_receipt"
            if decision not in {"paid", "rejected", "cancelled"} or not valid:
                raise ShopError("invalid_order_transition", 409)
            db.execute("UPDATE orders SET status=?,updated_at=? WHERE id=?", (decision, now, order_id))
            db.execute("UPDATE products SET status=?,updated_at=? WHERE id=?", ("sold" if decision == "paid" else "available", now, row["product_id"]))
            text = {"paid": "✅ <b>Оплата подтверждена.</b> Ваша вещь готовится к отправке.", "rejected": f"Оплата не подтверждена. Свяжитесь с @{self.config.owner_username} для уточнения.", "cancelled": "Заявка отменена, вещь снова доступна."}[decision]
            self.queue(db, f"order:{order_id}:{decision}:buyer", "message", row["user_id"], {"text": f"Заявка №{order_id}\n{text}"})
            for admin_id in self.config.admin_ids:
                self.queue(db, f"order:{order_id}:{decision}:admin:{admin_id}", "update_admin", admin_id, {"order_id": order_id})
            return self.order(db.execute("SELECT * FROM orders WHERE id=?", (order_id,)).fetchone())

    def expire_orders(self, db=None, now=None):
        if db is None:
            # Empty polling must not acquire SQLite's global writer lock.
            cutoff = now if now is not None else int(time.time())
            with self.connect() as conn:
                due = conn.execute("SELECT 1 FROM orders WHERE status='awaiting_receipt' AND expires_at<=? LIMIT 1", (cutoff,)).fetchone()
            if not due:
                return
            with self.connect(write=True) as conn:
                return self.expire_orders(conn, cutoff)
        now = now or int(time.time())
        rows = db.execute("SELECT * FROM orders WHERE status='awaiting_receipt' AND expires_at<=?", (now,)).fetchall()
        for row in rows:
            db.execute("UPDATE orders SET status='expired',updated_at=? WHERE id=?", (now, row["id"]))
            db.execute("UPDATE products SET status='available',updated_at=? WHERE id=? AND status='reserved'", (now, row["product_id"]))
            self.queue(db, f"order:{row['id']}:expired", "message", row["user_id"], {"text": f"Резерв по заявке №{row['id']} истёк. Если вы уже перевели деньги, сразу напишите @{self.config.owner_username}."})

    def create_text_draft(self, source_key, admin_id, parsed):
        with self.connect(write=True) as db:
            existing = db.execute("SELECT id FROM products WHERE source_key=?", (source_key,)).fetchone()
            if existing:
                return existing["id"]
            category = self._ensure_category(db, parsed["category"])
            now = int(time.time())
            cursor = db.execute("INSERT INTO products(source_key,title,description,category,size,measurements,price,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
                (source_key, parsed["title"], parsed["description"], category, parsed["size"], parsed["measurements"], parsed["price"], now, now))
            ident = cursor.lastrowid
            from .rich import draft_rich
            self.queue(db, f"text-import:{source_key}", "message", admin_id, {"rich_message": draft_rich(ident, parsed, 0, self.config.public_url)})
            return ident

    def add_import(self, group_key, admin_id, caption, file_id, source_key=None):
        now = time.time()
        with self.connect(write=True) as db:
            row = db.execute("SELECT * FROM import_groups WHERE group_key=?", (group_key,)).fetchone()
            alias = db.execute("SELECT * FROM import_groups WHERE group_key=?", (source_key,)).fetchone() if source_key else None
            product_id = alias["product_id"] if alias else None
            if row and row["product_id"]:
                if product_id and row["product_id"] != product_id:
                    raise ShopError("import_source_conflict", 409)
                product_id = row["product_id"]
            existing = db.execute("SELECT * FROM products WHERE id=?", (product_id,)).fetchone() if product_id else db.execute("SELECT * FROM products WHERE source_key=?", (group_key,)).fetchone()
            # Recover pre-alias albums only with both exact caption and exact stored file identity.
            if not existing and caption and group_key.startswith("album:"):
                candidates = db.execute("""SELECT DISTINCT p.* FROM products p JOIN import_groups g ON g.product_id=p.id
                    JOIN json_each(g.file_ids) f WHERE g.caption=? AND f.value=?
                    AND g.group_key NOT LIKE 'source:%' AND g.group_key NOT LIKE 'processed:%'""", (caption, file_id)).fetchall()
                if len(candidates) == 1:
                    existing = candidates[0]
                elif len(candidates) > 1:
                    raise ShopError("import_source_conflict", 409)
            if existing:
                product_id = existing["id"]
            duplicate = bool(existing and existing["deleted_at"] is None and (existing["source_key"] != group_key or not row or file_id in json.loads(row["file_ids"])))
            if not row:
                db.execute("INSERT INTO import_groups(group_key,admin_id,caption,file_ids,created_at,due_at,product_id) VALUES(?,?,?,?,?,?,?)", (group_key, admin_id, caption, json.dumps([file_id]), now, now+315360000 if duplicate else now+1.5, product_id))
            else:
                ids = json.loads(row["file_ids"])
                previous_ids = json.loads(alias["file_ids"]) if alias and alias["caption"] == group_key else []
                if previous_ids and previous_ids[0] != file_id and previous_ids[0] in ids:
                    ids[ids.index(previous_ids[0])] = file_id
                elif group_key.startswith("channel:") and not source_key:
                    ids = [file_id]
                if file_id not in ids:
                    if len(ids) >= 12:
                        raise ShopError("too_many_import_photos")
                    ids.append(file_id)
                generation = now if row["due_at"] > now+2 and not duplicate else row["created_at"]
                due = row["due_at"] if duplicate else min(generation+2, now+0.4)
                db.execute("UPDATE import_groups SET admin_id=?,caption=?,file_ids=?,due_at=?,created_at=?,product_id=? WHERE group_key=?", (admin_id, caption or row["caption"], json.dumps(ids), due, generation, product_id, group_key))
            if source_key:
                db.execute("""INSERT INTO import_groups(group_key,admin_id,caption,file_ids,created_at,due_at,product_id) VALUES(?,?,?,?,?,?,?)
                    ON CONFLICT(group_key) DO UPDATE SET caption=excluded.caption,file_ids=excluded.file_ids,product_id=excluded.product_id""",
                    (source_key, admin_id, group_key, json.dumps([file_id]), now, now+315360000, product_id))
            generation = db.execute("SELECT created_at FROM import_groups WHERE group_key=?", (group_key,)).fetchone()["created_at"]
            return {"product_id": product_id, "duplicate": duplicate, "restoring": bool(existing and existing["deleted_at"] is not None), "generation": generation}

    def save_import(self, group_key, parsed, images, generation=None, file_ids=None):
        now = int(time.time())
        with self.connect(write=True) as db:
            group = db.execute("SELECT * FROM import_groups WHERE group_key=?", (group_key,)).fetchone()
            if not group or (generation is not None and group["created_at"] != generation):
                raise ShopError("import_cancelled", 409)
            if file_ids is not None and json.loads(group["file_ids"]) != file_ids:
                raise ShopError("import_changed", 409)
            existing = db.execute("SELECT * FROM products WHERE id=?", (group["product_id"],)).fetchone() if group["product_id"] else db.execute("SELECT * FROM products WHERE source_key=?", (group_key,)).fetchone()
            restored = bool(existing and existing["deleted_at"] is not None)
            marker_key = f"processed:{group_key}"
            marker = db.execute("SELECT file_ids FROM import_groups WHERE group_key=?", (marker_key,)).fetchone()
            processed = json.loads(marker["file_ids"]) if marker else []
            ids = json.loads(group["file_ids"])
            if existing and not restored:
                # Duplicate active posts never reset editorial data, status, or photo ordering.
                if existing["source_key"] == group_key:
                    current = json.loads(existing["images"])
                    for file_id, image in zip(ids, images):
                        if file_id not in processed and image not in current and len(current) < 12:
                            current.append(image)
                    db.execute("UPDATE products SET images=?,updated_at=? WHERE id=?", (json.dumps(current), now, existing["id"]))
                product_id = existing["id"]
            else:
                parsed = dict(parsed)
                parsed["category"] = self._ensure_category(db, parsed["category"])
                canonical = group_key
                paid = existing and db.execute("SELECT 1 FROM orders WHERE product_id=? AND status='paid' LIMIT 1", (existing["id"],)).fetchone()
                if existing and not paid:
                    product_id = existing["id"]
                    db.execute("""UPDATE products SET source_key=?,title=?,description=?,category=?,size=?,measurements=?,price=?,images=?,status='draft',deleted_at=NULL,created_at=?,updated_at=? WHERE id=?""",
                        (canonical, parsed["title"], parsed["description"], parsed["category"], parsed["size"], parsed["measurements"], parsed["price"], json.dumps(images), now, now, product_id))
                else:
                    if existing:
                        # Paid historical orders must retain their original inventory row and unique paid reservation.
                        db.execute("UPDATE products SET source_key=NULL WHERE id=?", (existing["id"],))
                    cursor = db.execute("INSERT INTO products(source_key,title,description,category,size,measurements,price,images,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)", (canonical, parsed["title"], parsed["description"], parsed["category"], parsed["size"], parsed["measurements"], parsed["price"], json.dumps(images), now, now))
                    product_id = cursor.lastrowid
                    if existing:
                        db.execute("UPDATE import_groups SET product_id=? WHERE product_id=?", (product_id, existing["id"]))
            db.execute("UPDATE import_groups SET product_id=? WHERE group_key=? OR (group_key LIKE 'source:%' AND caption=?)", (product_id, group_key, group_key))
            db.execute("""INSERT INTO import_groups(group_key,admin_id,caption,file_ids,created_at,due_at,product_id) VALUES(?,?,?,?,?,?,?)
                ON CONFLICT(group_key) DO UPDATE SET file_ids=excluded.file_ids,product_id=excluded.product_id""",
                (marker_key, group["admin_id"], "", json.dumps(ids), group["created_at"], time.time()+315360000, product_id))
            if not existing or restored or (existing["source_key"] == group_key and ids != processed):
                from .rich import draft_rich
                product = db.execute("SELECT * FROM products WHERE id=?", (product_id,)).fetchone()
                content = dict(product)
                if product["status"] == "draft":
                    payload = {"rich_message": draft_rich(product_id, content, len(json.loads(product["images"])), self.config.public_url)}
                else:
                    markup = {"inline_keyboard": [[{"text": "Редактировать товар", "web_app": {"url": f"{self.config.public_url}?admin=1&product={product_id}"}}]]} if self.config.public_url.startswith("https://") else None
                    payload = {"text": "Фотографии карточки обновлены. Данные и статус товара сохранены.", "reply_markup": markup}
                self.queue(db, f"import:{group_key}:{group['created_at']}:{len(ids)}", "message", group["admin_id"], payload)
            return product_id
