from html import escape
from html.parser import HTMLParser
import json
import re


def e(value):
    return escape(str(value), quote=True)


def money(value):
    return f"{value:,}".replace(",", " ") + " ₽"


def rich_button(kind, label, *, value="", style=None):
    """Real Rich HTML button; values never become markup."""
    if kind not in {"url", "web_app", "callback_data", "copy_text", "disabled"}:
        raise ValueError("unsupported_rich_button")
    attribute = {"url": "url", "web_app": "url", "callback_data": "data", "copy_text": "text"}.get(kind)
    attrs = f' type="{kind}"'
    if attribute:
        attrs += f' {attribute}="{e(value)}"'
    if style in {"primary", "success", "danger", "link"}:
        attrs += f' style="{style}"'
    return f"<tg-button{attrs}>{e(label)}</tg-button>"


def button_row(*buttons):
    return '<tg-button-row align="center">' + "".join(buttons) + "</tg-button-row>"


def markup_to_rich(markup):
    rows = []
    for row in (markup or {}).get("inline_keyboard", []):
        buttons = []
        for button in row:
            label = button.get("text", "")
            if "web_app" in button:
                buttons.append(rich_button("web_app", label, value=button["web_app"]["url"], style="primary"))
            elif "url" in button:
                buttons.append(rich_button("url", label, value=button["url"]))
            elif "callback_data" in button:
                data = button["callback_data"]
                style = "success" if data.startswith("confirm:") else "danger" if data.startswith("reject:") else "primary"
                buttons.append(rich_button("callback_data", label, value=data, style=style))
            elif "copy_text" in button:
                buttons.append(rich_button("copy_text", label, value=button["copy_text"]["text"]))
            else:
                raise ValueError("unsupported_rich_button")
        if buttons:
            rows.append(button_row(*buttons))
    return "".join(rows)


class _LegacyHTML(HTMLParser):
    """Convert existing queued service text using only documented Rich HTML tags."""
    allowed = {"b", "strong", "i", "em", "u", "ins", "s", "strike", "del", "code", "pre", "blockquote", "p", "br", "a"}
    blocks = {"pre", "blockquote", "p"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self.has_blocks = [], False

    def handle_starttag(self, tag, attrs):
        if tag not in self.allowed:
            self.parts.append(e(self.get_starttag_text()))
            return
        self.has_blocks |= tag in self.blocks
        attributes = dict(attrs)
        if tag == "a":
            href = attributes.get("href", "")
            safe = href.startswith(("https://", "http://", "tg://", "mailto:", "tel:", "#"))
            self.parts.append(f'<a href="{e(href)}">' if safe else "<a>")
        elif tag == "blockquote" and "expandable" in attributes:
            self.parts.append("<blockquote expandable>")
        else:
            self.parts.append(f"<{tag}>")

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag != "br":
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        if tag in self.allowed:
            if tag != "br":
                self.parts.append(f"</{tag}>")
        else:
            self.parts.append(e(f"</{tag}>"))

    def handle_data(self, text):
        self.parts.append(e(text).replace("\n", "<br>"))


def legacy_rich_message(text, markup=None):
    parser = _LegacyHTML()
    parser.feed(text)
    parser.close()
    html = "".join(parser.parts)
    if not parser.has_blocks:
        html = f"<p>{html}</p>"
    return {"html": html + markup_to_rich(markup)}


def welcome_rich(public_url, owner_username):
    html = f'<img src="{e(public_url)}/bot-cover.jpg"/>' if public_url.startswith("https://") else "<h1>амерсфорт</h1>"
    if public_url.startswith("https://"):
        html += button_row(rich_button("web_app", "Открыть магазин", value=public_url, style="primary"))
    html += button_row(rich_button("url", "Связаться", value=f"https://t.me/{owner_username}"))
    return {"html": html}


def price_table(order):
    return ("<table compact><tr><td>Вещь</td><td align=\"right\">" + money(order["product_price"]) + "</td></tr>"
            "<tr><td>Доставка Ozon</td><td align=\"right\">400 ₽</td></tr>"
            "<tr><td><b>Итого</b></td><td align=\"right\"><b>" + money(order["total"]) + "</b></td></tr></table>")


def payment_rich(order, public_url=""):
    payment = order["payment"]
    if isinstance(payment, str):
        payment = json.loads(payment)
    html = (f"<h2>Заявка №{order['id']}</h2><p>{e(order['product_title'])}</p>" + price_table(order) +
            f"<hr/><h3>Реквизиты</h3><p>{e(payment['bank'])}<br>{e(payment['recipient'])}<br><code>{e(payment['card'])}</code></p>" +
            button_row(rich_button("copy_text", "Скопировать карту", value=payment["card"])) +
            '<p>После перевода отправьте фото или PDF чека сюда либо прикрепите его к заявке. Оплату проверит владелец.</p>')
    if order.get("expires_at"):
        html += f'<footer>Резерв до <tg-time unix="{int(order["expires_at"])}" format="wDT">указанного времени</tg-time></footer>'
    if public_url.startswith("https://"):
        html += button_row(rich_button("web_app", "Прикрепить чек", value=f"{public_url}?order={order['id']}", style="primary"))
    html += button_row(rich_button("callback_data", "Я оплатил и скинул чек", value=f"receipt:{order['id']}", style="success"))
    return {"html": html}


def admin_order_rich(order, public_url=""):
    status = {"pending_payment": "Проверить оплату", "paid": "Оплата подтверждена", "rejected": "Оплата не подтверждена", "cancelled": "Заявка отменена", "expired": "Резерв истёк"}.get(order["status"], "Ожидает чек")
    username = f"@{order['username']}" if order.get("username") else "Покупатель"
    phone = re.sub(r"[^\d+]", "", order["phone"])
    product_button = button_row(rich_button("web_app", "Открыть вещь", value=f"{public_url.rstrip('/')}?product={int(order['product_id'])}")) if public_url.startswith("https://") else ""
    html = (f"<h2>{status}</h2><p>Заявка №{order['id']} · Товар #{order['product_id']}</p>"
            f"<h3>{e(order['product_title'])}</h3>" + product_button + f"<p>Размер: {e(order['product_size']) or 'уточнить'}</p>" + price_table(order) +
            f'<hr/><p><a href="tg://user?id={int(order["user_id"])}">{e(username)}</a> · <code>{int(order["user_id"])}</code></p>'
            f'<details open><summary>Доставка Ozon</summary><p>{e(order["full_name"])}<br><a href="tel:{e(phone)}">{e(order["phone"])}</a><br>'
            f'{e(order["city"])}<br>{e(order["ozon_address"])}</p>')
    if order.get("email"):
        html += f'<p><a href="mailto:{e(order["email"])}">{e(order["email"])}</a></p>'
    html += "</details>"
    if order["status"] == "pending_payment":
        html += button_row(rich_button("callback_data", "Подтвердить оплату", value=f"confirm:{order['id']}", style="success"),
                           rich_button("callback_data", "Отклонить", value=f"reject:{order['id']}", style="danger"))
    return {"html": html}


def draft_rich(product_id, parsed, image_count, public_url):
    price = money(parsed["price"]) if parsed["price"] else "не указана"
    html = (f"<h2>{e(parsed['title'])}</h2><p><mark>Черновик · #{product_id}</mark></p><table compact>"
            f"<tr><td>Цена</td><td>{price}</td></tr><tr><td>Размер</td><td>{e(parsed['size']) or 'не указан'}</td></tr>"
            f"<tr><td>Категория</td><td>{e(parsed['category']) or 'не указана'}</td></tr><tr><td>Фото</td><td>{image_count}</td></tr></table>")
    if not image_count:
        html += "<p>Добавьте фотографии в редакторе перед публикацией.</p>"
    if public_url.startswith("https://"):
        html += button_row(rich_button("web_app", "Редактировать", value=f"{public_url}?admin=1&product={product_id}", style="primary"))
    return {"html": html}
