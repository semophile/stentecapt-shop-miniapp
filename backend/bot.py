"""Single durable long-polling worker. Never run multiple replicas for one token."""
import asyncio
from collections import defaultdict
import hashlib
import json
import logging
from pathlib import Path
import re
import time

from .config import Config
from .media import save_product_image, save_receipt
from .parser import parse_post
from .rich import admin_order_rich, e, legacy_rich_message, payment_rich, welcome_rich
from .store import ShopError, Store
from .telegram import Telegram, TelegramError

logger = logging.getLogger("stentecapt.bot")


def safe_error(error):
    candidate = getattr(error, "code", "")
    if isinstance(candidate, str) and re.fullmatch(r"[a-z0-9_]{1,80}", candidate):
        return candidate
    return "operation_timeout" if isinstance(error, TimeoutError) else "unexpected_error"


def timing(operation, phase, started, **fields):
    extra = " ".join(f"{key}={value}" for key, value in fields.items())
    logger.info("%s phase=%s elapsed_ms=%d %s", operation, phase, (time.perf_counter()-started)*1000, extra)


class Bot:
    def __init__(self, config, store=None, telegram=None):
        self.config = config
        self.store = store or Store(config)
        self.telegram = telegram or Telegram(config.token)
        self._download_slots = asyncio.Semaphore(4)
        self._encode_slots = asyncio.Semaphore(2)
        self._image_locks = {}
        self._next_expiry = 0

    def menu(self):
        rows = []
        if self.config.public_url.startswith("https://"):
            rows.append([{"text": "Открыть магазин", "web_app": {"url": self.config.public_url}}])
        rows.append([{"text": "Связаться", "url": f"https://t.me/{self.config.owner_username}"}])
        return {"inline_keyboard": rows}

    def reply(self, update_id, user_id, text, markup=None, suffix="reply"):
        self.store.notify_text(f"update:{update_id}:{suffix}", user_id, text, markup)

    def reply_rich(self, update_id, user_id, rich_message, suffix="reply"):
        with self.store.connect(write=True) as db:
            self.store.queue(db, f"update:{update_id}:{suffix}", "message", user_id, {"rich_message": rich_message})

    async def handle(self, update):
        if "callback_query" in update:
            return await self.callback(update["update_id"], update["callback_query"])
        message = update.get("message")
        if not message or message.get("chat", {}).get("type") != "private":
            return
        user = message.get("from", {})
        user_id = user.get("id")
        if type(user_id) is not int or message["chat"]["id"] != user_id or user.get("is_bot"):
            return
        update_id = update["update_id"]
        text = message.get("text", "").strip()
        command = text.split(maxsplit=1)[0].split("@")[0].lower() if text.startswith("/") else ""
        rest = text.split(maxsplit=1)[1].strip() if " " in text else ""
        if command == "/start":
            if rest == "import" and user_id in self.config.admin_ids:
                self.reply(update_id, user_id, "<b>Добавить товар</b>\n\nОтправьте сюда фото или альбом с названием и ценой — напрямую, из канала или из «Избранного». Можно отправить только текст: фотографии добавите в редакторе черновика.")
                return
            if rest.startswith("order_") and rest[6:].isdigit():
                try:
                    order = self.store.get_order(int(rest[6:]), user_id)
                    self.reply_rich(update_id, user_id, payment_rich(order, self.config.public_url))
                except ShopError:
                    self.reply(update_id, user_id, "Заявка не найдена. Откройте раздел «Заказы» в мини-приложении.", self.menu())
            else:
                with self.store.connect(write=True) as db:
                    self.store.queue(db, f"update:{update_id}:welcome", "welcome", user_id, {"text": "<b>амерсфорт</b>", "reply_markup": self.menu()})
            return
        if command == "/help":
            self.reply(update_id, user_id, self.admin_help() if user_id in self.config.admin_ids else "<b>амерсфорт</b>\nМагазин и связь с владельцем — ниже.", self.menu())
            return
        if user_id in self.config.admin_ids and command:
            try:
                self.admin_command(update_id, user_id, command, rest)
            except (ShopError, ValueError) as error:
                code = error.code if isinstance(error, ShopError) else "invalid_command"
                self.reply(update_id, user_id, f"Не получилось: <code>{e(code)}</code>. Инструкция: /help")
            return
        photo = message.get("photo", [])
        document = message.get("document")
        origin = message.get("forward_origin", {})
        is_forward = origin.get("type") == "channel" or bool(message.get("forward_from_chat", {}).get("type") == "channel")
        any_forward = bool(origin or message.get("forward_from_chat") or message.get("forward_from") or message.get("forward_sender_name"))
        if is_forward and user_id not in self.config.admin_ids:
            self.reply(update_id, user_id, f"Добавлять товары может только администратор. Ваш Telegram ID: <code>{user_id}</code>. Передайте его владельцу для настройки доступа.")
            return
        is_admin = user_id in self.config.admin_ids
        image_file_id = photo[-1]["file_id"] if photo else document["file_id"] if document and document.get("mime_type") in {"image/jpeg", "image/png", "image/webp"} else None
        if is_admin and text and not photo and not document:
            started = time.perf_counter()
            product_id = self.store.create_text_draft(f"text:{user_id}:{message['message_id']}", user_id, parse_post(text))
            timing("ADD_PRODUCT", "text_draft", started, product_id=product_id)
            return
        # Direct uncaptioned images remain receipts when this admin has a buyer order.
        own_receipt = is_admin and image_file_id and not any_forward and not message.get("media_group_id") and not message.get("caption") and any(order["status"] == "awaiting_receipt" and order["expires_at"] > int(time.time()) for order in self.store.orders(user_id))
        if is_admin and image_file_id and not own_receipt:
            origin_chat = origin.get("chat", message.get("forward_from_chat", {})).get("id", 0)
            origin_message = origin.get("message_id", message.get("forward_from_message_id", message["message_id"]))
            # media_group_id groups this forwarding; source identity deduplicates single reposts.
            group_key = f"album:{message['chat']['id']}:{message['media_group_id']}" if message.get("media_group_id") else f"channel:{origin_chat}:{origin_message}" if is_forward else f"message:{user_id}:{message['message_id']}"
            started = time.perf_counter()
            result = self.store.add_import(group_key, user_id, message.get("caption", ""), image_file_id, source_key=f"source:{origin_chat}:{origin_message}" if is_forward else None)
            timing("ADD_PRODUCT", "accepted", started, duplicate=int(result["duplicate"]), restoring=int(result["restoring"]))
            if result["duplicate"]:
                markup = {"inline_keyboard": [[{"text": "Редактировать товар", "web_app": {"url": f"{self.config.public_url}?admin=1&product={result['product_id']}"}}]]} if self.config.public_url.startswith("https://") else None
                key = f"import-duplicate:{group_key}" if message.get("media_group_id") else f"import-duplicate-update:{update_id}"
                self.store.notify_text(key, user_id, "Этот товар уже есть. Карточка сохранена без изменений.", markup)
            else:
                with self.store.connect(write=True) as db:
                    self.store.queue(db, f"import-received:{group_key}:{result['generation']}", "message", user_id, {"text": "Пост принят. Восстанавливаю черновик…" if result["restoring"] else "Пост принят. Создаю черновик…"})
            return
        if photo or document:
            active = [order for order in self.store.orders(user_id) if order["status"] == "awaiting_receipt" and order["expires_at"] > int(time.time())]
            if not active:
                self.reply(update_id, user_id, "<b>амерсфорт</b>", self.menu())
                return
            if len(active) != 1:
                self.reply(update_id, user_id, "Для этого чека не удалось однозначно выбрать заявку. Прикрепите чек к нужной заявке в разделе «Заказы» мини-приложения.", self.menu())
                return
            file_id = photo[-1]["file_id"] if photo else document["file_id"]
            try:
                async with self._download_slots:
                    async with asyncio.timeout(20):
                        content = await self.telegram.download(file_id)
                async with self._encode_slots:
                    path, mime = await asyncio.to_thread(save_receipt, content, self.config.data_dir / "receipts")
                try:
                    self.store.attach_receipt(active[0]["id"], user_id, path, mime)
                    if self.store.get_order(active[0]["id"], user_id)["receipt_path"] != path:
                        Path(path).unlink(missing_ok=True)
                except BaseException:
                    Path(path).unlink(missing_ok=True)
                    raise
            except (ShopError, TelegramError, TimeoutError):
                self.reply(update_id, user_id, "Не удалось принять чек. Пришлите JPG, PNG или PDF до 10 МБ либо прикрепите его в мини-приложении.")
            return
        self.reply(update_id, user_id, "<b>амерсфорт</b>", self.menu())

    def admin_help(self):
        return ("<b>Управление магазином</b>\n\nПришлите фото с подписью, альбом или текст — напрямую, из канала или из «Избранного». Альбом объединится в одну карточку; импорт создаёт черновик.\n\n"
                "<code>/items</code> — последние карточки\n<code>/edit ID price=2400 size=M category=Лонгсливы</code>\n"
                "<code>/edit ID title=Название description=Описание measurements=Замеры</code>\n"
                "<code>/publish ID</code> — опубликовать\n<code>/hide ID</code> — скрыть\n<code>/delete ID</code> — удалить из каталога\n"
                "<code>/cancel ORDER_ID</code> — снять резерв без чека\n<code>/payment</code> — проверить реквизиты\n"
                "<code>/requisites Банк | Номер карты | Получатель</code> — сохранить настоящие реквизиты.\n\n"
                "Цены определяются только по явной сумме с ₽/руб. или строке «цена:». Скидки и часы не используются. Проверка чека — кнопками в заявке.")

    def admin_command(self, update_id, user_id, command, rest):
        if command == "/items":
            items = self.store.products(admin=True)[:30]
            self.reply(update_id, user_id, "<b>Карточки</b>\n" + ("\n".join(f"#{p['id']} · {e(p['title'][:70])} · {p['price'] or 'цена?'} · {e(p['status'])}" for p in items) or "Пока пусто. Перешлите пост из канала."))
        elif command == "/edit":
            product_id, raw = rest.split(maxsplit=1)
            pairs = re.findall(r"(?:^|\s)(title|price|size|category|description|measurements)=(.*?)(?=\s(?:title|price|size|category|description|measurements)=|$)", raw)
            values = {key: int(value) if key == "price" else value.strip() for key, value in pairs}
            if not values:
                raise ValueError
            limits = {"title": 200, "size": 40, "category": 100, "description": 4000, "measurements": 300}
            if any(len(value) > limits[key] for key, value in values.items() if key != "price"):
                raise ValueError
            self.store.patch_product(int(product_id), values)
            self.reply(update_id, user_id, f"Карточка #{int(product_id)} обновлена. Публикация: <code>/publish {int(product_id)}</code>")
        elif command in {"/publish", "/hide", "/delete"}:
            product_id = int(rest)
            if command == "/delete":
                self.store.delete_product(product_id)
            else:
                self.store.patch_product(product_id, {"status": "available" if command == "/publish" else "hidden"})
            self.reply(update_id, user_id, f"Карточка #{product_id}: " + {"/publish": "опубликована", "/hide": "скрыта", "/delete": "удалена из каталога"}[command])
        elif command == "/cancel":
            self.store.decide(int(rest), "cancelled", user_id)
            self.reply(update_id, user_id, "Резерв снят.")
        elif command == "/payment":
            payment = self.store.payment()
            card = payment["card"]
            self.reply(update_id, user_id, "<b>Реквизиты</b>\n" + (f"{e(payment['bank'])}\nКарта: •••• {e(card[-4:])}\n{e(payment['recipient'])}" if all(payment.values()) else "Не настроены. Команда /requisites из /help."))
        elif command == "/requisites":
            values = [part.strip() for part in rest.split("|")]
            if len(values) != 3 or not all(values) or not 12 <= len(re.sub(r"\D", "", values[1])) <= 19 or any(len(part) > 150 for part in values):
                raise ValueError
            with self.store.connect(write=True) as db:
                for key, value in zip(("bank", "card", "recipient"), values):
                    db.execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (f"payment_{key}", value))
            self.reply(update_id, user_id, "Реквизиты сохранены. Новые заявки используют их, созданные ранее сохраняют прежние реквизиты.")
        else:
            self.reply(update_id, user_id, self.admin_help())

    async def callback(self, update_id, query):
        user_id = query.get("from", {}).get("id")
        message = query.get("message", {})
        private = message.get("chat", {}).get("type") == "private" and message.get("chat", {}).get("id") == user_id
        result = "Готово"
        try:
            action, number = query.get("data", "").split(":", 1)
            order_id = int(number)
            if action in {"confirm", "reject"}:
                self.store.decide(order_id, "paid" if action == "confirm" else "rejected", user_id, private=private)
                result = "Оплата подтверждена" if action == "confirm" else "Заявка отклонена"
            elif action == "receipt" and private:
                order = self.store.get_order(order_id, user_id)
                result = "Чек получен, ожидайте проверки" if order["status"] in {"pending_payment", "paid"} else "Пришлите фото или PDF чека в этот чат" if order["status"] == "awaiting_receipt" else "Заявка закрыта. Напишите владельцу"
            else:
                raise ShopError("forbidden", 403)
        except (ShopError, ValueError) as error:
            result = "Действие недоступно" if not isinstance(error, ShopError) else {"forbidden": "Нет доступа", "invalid_order_transition": "Заявка уже обработана"}.get(error.code, "Заявка не найдена")
        try:
            await self.telegram.call("answerCallbackQuery", {"callback_query_id": query["id"], "text": result, "show_alert": True})
        except TelegramError:
            pass

    async def flush_imports(self):
        with self.store.connect() as db:
            groups = [dict(row) for row in db.execute("SELECT * FROM import_groups WHERE due_at<=? AND group_key NOT LIKE 'source:%' AND group_key NOT LIKE 'processed:%' ORDER BY due_at LIMIT 10", (time.time(),))]
        slots = asyncio.Semaphore(3)
        async def run(group):
            async with slots:
                await self._import_group(group)
        await asyncio.gather(*(run(group) for group in groups))

    async def _import_photo(self, file_id):
        name = hashlib.sha256(file_id.encode()).hexdigest()[:32]
        lock = self._image_locks.setdefault(name, asyncio.Lock())
        async with lock:
            directory = self.config.data_dir / "media"
            if all((directory / f"{name}{suffix}").is_file() for suffix in (".webp", "-thumb.webp")):
                return name
            started = time.perf_counter()
            async with self._download_slots:
                async with asyncio.timeout(20):
                    content = await self.telegram.download(file_id)
            timing("ADD_PRODUCT", "image_download", started)
            started = time.perf_counter()
            async with self._encode_slots:
                await asyncio.to_thread(save_product_image, content, directory, name)
            timing("ADD_PRODUCT", "image_encode", started)
            return name

    async def _import_group(self, group):
        started = time.perf_counter()
        try:
            ids = json.loads(group["file_ids"])
            if not ids or len(ids) > 12:
                raise ShopError("invalid_import_photos")
            parsed = parse_post(group["caption"])
            timing("ADD_PRODUCT", "validation", started, photo_count=len(ids))
            results = await asyncio.gather(*(self._import_photo(file_id) for file_id in ids), return_exceptions=True)
            for result in results:
                if isinstance(result, BaseException):
                    raise result
            database_started = time.perf_counter()
            product_id = self.store.save_import(group["group_key"], parsed, results, generation=group["created_at"], file_ids=ids)
            with self.store.connect(write=True) as db:
                db.execute("UPDATE import_groups SET due_at=? WHERE group_key=? AND file_ids=? AND created_at=?", (time.time()+315360000, group["group_key"], group["file_ids"], group["created_at"]))
            timing("ADD_PRODUCT", "database", database_started, product_id=product_id)
            timing("ADD_PRODUCT", "total", started, product_id=product_id, status="ok")
        except Exception as error:
            code = safe_error(error)
            if code in {"import_cancelled", "import_changed"}:
                timing("ADD_PRODUCT", "total", started, status=code)
                return
            logger.warning("ADD_PRODUCT failed code=%s error_type=%s elapsed_ms=%d", code, type(error).__name__, (time.perf_counter()-started)*1000)
            permanent = isinstance(error, ShopError) and error.status < 500
            reason = {"invalid_image": "Фотография повреждена или имеет неподдерживаемый формат.", "image_too_large": "Фотография больше 10 МБ.", "invalid_import_photos": "В карточке должно быть от 1 до 12 фотографий.", "import_source_conflict": "Фотографии относятся к разным существующим карточкам."}.get(code, "Не удалось загрузить фотографии или сохранить карточку.")
            action = "Перешлите пост снова после исправления." if permanent else "Пост сохранён; повторю попытку через 30 секунд. Можно также переслать пост заново."
            try:
                with self.store.connect(write=True) as db:
                    current = db.execute("SELECT created_at FROM import_groups WHERE group_key=?", (group["group_key"],)).fetchone()
                    if not current or current["created_at"] != group["created_at"]:
                        return
                    db.execute("UPDATE import_groups SET due_at=? WHERE group_key=?", (time.time()+(315360000 if permanent else 30), group["group_key"]))
                    self.store.queue(db, f"import-error:{group['group_key']}:{group['created_at']}:{code}", "message", group["admin_id"], {"text": f"<b>Не удалось добавить товар</b>\n{reason}\n{action}\nКод: <code>{code}</code>"})
            except Exception as notification_error:
                logger.error("import_error_notification_failed code=%s error_type=%s", safe_error(notification_error), type(notification_error).__name__)

    async def flush_outbox(self):
        with self.store.connect() as db:
            jobs = [dict(row) for row in db.execute("SELECT * FROM outbox WHERE delivered_at IS NULL AND next_attempt<=? ORDER BY id LIMIT 20", (int(time.time()),))]
        recipients = defaultdict(list)
        for job in jobs:
            recipients[job["recipient"]].append(job)
        slots = asyncio.Semaphore(4)
        async def deliver_recipient(recipient_jobs):
            async with slots:
                for job in recipient_jobs:
                    await self._deliver_job(job)
        await asyncio.gather(*(deliver_recipient(recipient_jobs) for recipient_jobs in recipients.values()))

    async def _deliver_job(self, job):
        started = time.perf_counter()
        try:
            payload = json.loads(job["payload"])
            async with asyncio.timeout(35):
                if job["kind"] == "welcome":
                    await self.telegram.call("sendRichMessage", {"chat_id": job["recipient"], "rich_message": welcome_rich(self.config.public_url, self.config.owner_username)})
                elif job["kind"] == "message":
                    rich_message = payload.get("rich_message") or legacy_rich_message(payload["text"], payload.get("reply_markup"))
                    await self.telegram.call("sendRichMessage", {"chat_id": job["recipient"], "rich_message": rich_message})
                elif job["kind"] == "admin_receipt":
                    order = self.store.get_order(payload["order_id"])
                    await self.telegram.call("sendDocument", {"chat_id": job["recipient"], "caption": f"🧾 Чек к заявке №{order['id']}"}, Path(order["receipt_path"]))
                elif job["kind"] == "admin_order":
                    order = self.store.get_order(payload["order_id"])
                    with self.store.connect() as db:
                        receipt_job = db.execute("SELECT delivered_at FROM outbox WHERE event_key=?", (f"order:{order['id']}:receipt-file:{job['recipient']}",)).fetchone()
                    if not receipt_job or receipt_job["delivered_at"] is None:
                        raise ShopError("receipt_delivery_pending", 503)
                    result = await self.telegram.call("sendRichMessage", {"chat_id": job["recipient"], "rich_message": admin_order_rich(order, self.config.public_url)})
                    with self.store.connect(write=True) as db:
                        db.execute("INSERT OR IGNORE INTO admin_messages(order_id,chat_id,message_id) VALUES(?,?,?)", (order["id"], job["recipient"], result["message_id"]))
                elif job["kind"] == "update_admin":
                    order = self.store.get_order(payload["order_id"])
                    with self.store.connect() as db:
                        messages = [dict(row) for row in db.execute("SELECT * FROM admin_messages WHERE order_id=? AND chat_id=?", (order["id"], job["recipient"]))]
                    for message in messages:
                        try:
                            await self.telegram.call("editMessageText", {"chat_id": message["chat_id"], "message_id": message["message_id"], "rich_message": admin_order_rich(order, self.config.public_url), "reply_markup": {"inline_keyboard": []}})
                        except TelegramError as error:
                            if error.code != "telegram_message_not_modified":
                                raise
                else:
                    raise ShopError("invalid_outbox_kind")
            with self.store.connect(write=True) as db:
                db.execute("UPDATE outbox SET delivered_at=?,last_error=NULL WHERE id=?", (int(time.time()), job["id"]))
            if time.perf_counter()-started > 1:
                timing("BOT_OUTBOX", "delivery", started, status="ok", kind=job["kind"])
        except Exception as error:
            code = safe_error(error)
            try:
                with self.store.connect(write=True) as db:
                    delay = min(3600, 2 ** min(job["attempts"]+1, 12))
                    db.execute("UPDATE outbox SET attempts=attempts+1,next_attempt=?,last_error=? WHERE id=?", (int(time.time())+delay, code, job["id"]))
            except Exception as write_error:
                logger.error("outbox_retry_persistence_failed code=%s error_type=%s", safe_error(write_error), type(write_error).__name__)
            logger.warning("outbox_retry code=%s error_type=%s elapsed_ms=%d", code, type(error).__name__, (time.perf_counter()-started)*1000)

    async def process_updates(self):
        with self.store.connect() as db:
            updates = [dict(row) for row in db.execute("SELECT * FROM bot_updates WHERE processed_at IS NULL ORDER BY id LIMIT 100")]
        users = defaultdict(list)
        for row in updates:
            try:
                update = json.loads(row["payload"])
                sender = update.get("message", update.get("callback_query", {})).get("from", {}).get("id", row["id"])
            except (ValueError, TypeError, AttributeError):
                sender = row["id"]
            users[sender].append(row)
        slots = asyncio.Semaphore(4)
        async def process_user(rows):
            async with slots:
                for row in rows:
                    await self._process_update(row)
        await asyncio.gather(*(process_user(rows) for rows in users.values()))

    async def _process_update(self, row):
        started = time.perf_counter()
        update = {}
        try:
            update = json.loads(row["payload"])
            await self.handle(update)
        except Exception as error:
            code = safe_error(error)
            logger.warning("bot_update_failed code=%s error_type=%s", code, type(error).__name__)
            message = update.get("message", {}) if isinstance(update, dict) else {}
            user_id = message.get("from", {}).get("id")
            if type(user_id) is int and message.get("chat", {}).get("type") == "private" and message["chat"].get("id") == user_id:
                text = f"Не получилось обработать сообщение. Попробуйте ещё раз. Код: <code>{code}</code>"
                if user_id in self.config.admin_ids:
                    text = f"<b>Не удалось выполнить действие</b>\nПопробуйте ещё раз или перешлите пост повторно. Код: <code>{code}</code>"
                try:
                    self.reply(row["id"], user_id, text, suffix="error")
                except Exception as notification_error:
                    logger.error("update_error_notification_failed code=%s error_type=%s", safe_error(notification_error), type(notification_error).__name__)
                    return
        try:
            with self.store.connect(write=True) as db:
                # Retain ID for deduplication but erase raw updates containing personal data.
                db.execute("UPDATE bot_updates SET processed_at=?,payload='{}' WHERE id=?", (int(time.time()), row["id"]))
        except Exception as persistence_error:
            logger.error("update_completion_retry code=%s error_type=%s", safe_error(persistence_error), type(persistence_error).__name__)
        if time.perf_counter()-started > 0.25:
            timing("BOT_UPDATE", "total", started)

    async def poll(self):
        while True:
            try:
                with self.store.connect() as db:
                    row = db.execute("SELECT value FROM settings WHERE key='bot_offset'").fetchone()
                    offset = int(row["value"]) if row else 0
                updates = await self.telegram.call("getUpdates", {"offset": offset, "timeout": 20, "allowed_updates": ["message", "callback_query"]})
                if updates:
                    with self.store.connect(write=True) as db:
                        for update in updates:
                            db.execute("INSERT OR IGNORE INTO bot_updates(id,payload) VALUES(?,?)", (update["update_id"], json.dumps(update, ensure_ascii=False)))
                        db.execute("INSERT INTO settings(key,value) VALUES('bot_offset',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (str(max(u["update_id"] for u in updates)+1),))
            except Exception as error:
                logger.warning("poll_retry code=%s error_type=%s", safe_error(error), type(error).__name__)
                await asyncio.sleep(3)

    async def housekeeping(self):
        await asyncio.gather(self._updates_loop(), self._imports_loop(), self._outbox_loop())

    async def _updates_loop(self):
        while True:
            try:
                if time.monotonic() >= self._next_expiry:
                    self.store.expire_orders()
                    self._next_expiry = time.monotonic()+10
                await self.process_updates()
            except Exception as error:
                logger.error("updates_loop_retry code=%s error_type=%s", safe_error(error), type(error).__name__)
            await asyncio.sleep(0.25)

    async def _imports_loop(self):
        while True:
            try:
                await self.flush_imports()
            except Exception as error:
                logger.error("imports_loop_retry code=%s error_type=%s", safe_error(error), type(error).__name__)
            await asyncio.sleep(0.25)

    async def _outbox_loop(self):
        while True:
            try:
                await self.flush_outbox()
            except Exception as error:
                logger.error("outbox_loop_retry code=%s error_type=%s", safe_error(error), type(error).__name__)
            await asyncio.sleep(0.25)

    async def run(self):
        if not self.config.token:
            raise SystemExit("BOT_TOKEN_required")
        self.store.migrate()
        # Polling and housekeeping cooperate; only housekeeping processes persisted updates.
        try:
            await asyncio.gather(self.poll(), self.housekeeping())
        finally:
            await self.telegram.close()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(name)s %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    asyncio.run(Bot(Config()).run())
