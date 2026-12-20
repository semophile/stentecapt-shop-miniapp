import re


def parse_post(text: str) -> dict:
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    title = lines[0][:200] if lines else "Новая вещь"
    price_matches = []
    # Explicit currency or labelled price only. Never infer discounts, times or numbers in a title.
    for line in lines:
        if re.search(r"скид|достав|первые|час|процент|%", line, re.I) and not re.search(r"цена\s*[:—=-]\s*\d", line, re.I):
            continue
        for match in re.finditer(r"(?<![\d.,])([1-9]\d{0,2}(?:[ \u00a0]\d{3})+|[1-9]\d{0,6})\s*(?:₽|руб(?:лей|ля|ль)?\.?|р\.?)(?=$|[\s,.!;)])", line, re.I):
            price_matches.append(int(re.sub(r"\s", "", match.group(1))))
        labelled = re.search(r"(?:цена|price)\s*[:—=-]\s*([1-9]\d{0,2}(?:[ \u00a0]\d{3})+|[1-9]\d{0,6})(?![\d.,])", line, re.I)
        if labelled:
            price_matches.append(int(re.sub(r"\s", "", labelled.group(1))))
    prices = set(price_matches)
    price = prices.pop() if len(prices) == 1 else None
    size = re.search(r"(?:размер|size)\s*[:—=-]\s*([^\n]{1,40})", text, re.I)
    measurements = re.search(r"(?:замеры|measurements)\s*[:—=-]\s*([^\n]{1,300})", text, re.I)
    category = re.search(r"(?:категория|category)\s*[:—=-]\s*([^\n]{1,100})", text, re.I)
    lower = title.lower()
    inferred = "Верхняя одежда" if re.search(r"куртк|пальто|jacket|coat", lower) else "Свитеры, джемперы, кардиганы" if re.search(r"свитер|джемпер|кардиган|sweater|cardigan", lower) else "Зипки, худи, свитшоты, лонгсливы" if re.search(r"худи|лонгслив|свитшот|зипк|hood|longsleeve|sweatshirt", lower) else "Другое"
    return {"title": title, "description": text[:4000], "price": price if price and price <= 10000000 else None,
            "size": size.group(1).strip() if size else "", "measurements": measurements.group(1).strip() if measurements else "",
            "category": category.group(1).strip() if category else inferred}
