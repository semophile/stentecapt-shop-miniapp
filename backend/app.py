from collections import defaultdict, deque
from contextlib import asynccontextmanager
import re
import logging
import time
from typing import Annotated, Literal

from fastapi import Body, Depends, FastAPI, Header, UploadFile, File, Request
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from fastapi.exceptions import RequestValidationError
from fastapi.exception_handlers import request_validation_exception_handler
from pydantic import BaseModel, ConfigDict, Field, field_validator
from starlette.concurrency import run_in_threadpool

from .auth import AuthError, validate_init_data
from .config import Config
from .media import MAX_RECEIPT, save_product_image, save_receipt
from .store import ShopError, Store

logger = logging.getLogger("uvicorn.error")


class BodyLimit:
    def __init__(self, app, limit=MAX_RECEIPT+128*1024):
        self.app, self.limit = app, limit

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        headers = dict(scope.get("headers", []))
        try:
            too_big = int(headers.get(b"content-length", b"0")) > self.limit
        except ValueError:
            too_big = True
        if too_big:
            return await JSONResponse({"detail": "request_too_large"}, 413)(scope, receive, send)
        total = 0
        async def limited_receive():
            nonlocal total
            message = await receive()
            total += len(message.get("body", b""))
            if total > self.limit:
                from starlette.exceptions import HTTPException
                raise HTTPException(413, "request_too_large")
            return message
        await self.app(scope, limited_receive, send)


class OrderInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    product_id: int = Field(gt=0, strict=True)
    full_name: str = Field(min_length=5, max_length=120)
    phone: str = Field(min_length=8, max_length=32)
    city: str = Field(min_length=2, max_length=80)
    ozon_address: str = Field(min_length=5, max_length=160)
    email: str = Field(default="", max_length=100)
    request_key: str = Field(min_length=8, max_length=100, pattern=r"^[A-Za-z0-9_-]+$")

    @field_validator("phone")
    @classmethod
    def valid_phone(cls, value):
        digits = re.sub(r"\D", "", value)
        if not 10 <= len(digits) <= 15 or re.search(r"[^\d+()\s-]", value):
            raise ValueError("invalid_phone")
        return value

    @field_validator("email")
    @classmethod
    def valid_email(cls, value):
        if value and not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", value):
            raise ValueError("invalid_email")
        return value


class ProductPatch(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    title: str | None = Field(default=None, min_length=1, max_length=200)
    description: str | None = Field(default=None, max_length=4000)
    category: str | None = Field(default=None, min_length=1, max_length=100)
    size: str | None = Field(default=None, max_length=40)
    measurements: str | None = Field(default=None, max_length=300)
    price: int | None = Field(default=None, gt=0, le=10000000, strict=True)
    status: Literal["draft", "available", "hidden"] | None = None
    images: list[str] | None = Field(default=None, max_length=12)


class CategoryInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(max_length=400)


class CategoryDelete(BaseModel):
    model_config = ConfigDict(extra="forbid")
    move_to_id: int | None = Field(default=None, gt=0, strict=True)


class DiscountInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    percent: int = Field(ge=0, le=100, strict=True)


def create_app(config: Config | None = None):
    config = config or Config()
    store = Store(config)
    @asynccontextmanager
    async def lifespan(app):
        store.migrate()
        yield
    app = FastAPI(title="stentecapt", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.store = store
    app.add_middleware(BodyLimit)
    app.mount("/media", StaticFiles(directory=config.data_dir / "media"), name="media")
    attempts = defaultdict(deque)
    last_catalog_log = 0.0

    @app.exception_handler(ShopError)
    async def shop_error(request, exc):
        route = getattr(request.scope.get("route"), "path", "unmatched")
        if request.method in {"POST", "PATCH", "DELETE"} and route.startswith("/api/admin/"):
            logger.warning("ADMIN_MUTATION_FAILED route=%s code=%s", route, exc.code)
        return JSONResponse({"detail": exc.code}, status_code=exc.status)

    @app.exception_handler(RequestValidationError)
    async def validation_error(request, exc):
        route = getattr(request.scope.get("route"), "path", "unmatched")
        if request.method in {"POST", "PATCH", "DELETE"} and route.startswith("/api/admin/"):
            logger.warning("ADMIN_MUTATION_FAILED route=%s code=invalid_fields", route)
        return await request_validation_exception_handler(request, exc)

    def rate(key, limit=15):
        now = time.monotonic()
        if len(attempts) > 10000:
            attempts.clear()
        bucket = attempts[key]
        while bucket and bucket[0] < now-60:
            bucket.popleft()
        if len(bucket) >= limit:
            raise ShopError("rate_limited", 429)
        bucket.append(now)

    def user(request: Request, x_telegram_init_data: Annotated[str, Header()] = ""):
        try:
            result = validate_init_data(x_telegram_init_data, config.token)
        except AuthError:
            rate(("invalid_auth", request.client.host if request.client else "unknown"), 30)
            raise ShopError("invalid_auth", 401) from None
        if request.method in {"POST", "PATCH", "DELETE"}:
            rate(("mutation", result["id"]), 90 if result["id"] in config.admin_ids else 15)
        return result

    def admin(current=Depends(user)):
        if current["id"] not in config.admin_ids:
            raise ShopError("forbidden", 403)
        return current

    @app.get("/api/health")
    def health():
        with store.connect() as db:
            db.execute("SELECT 1").fetchone()
        return {"ok": True}

    @app.get("/api/catalog")
    def catalog():
        store.expire_orders()
        return store.catalog()

    @app.get("/api/products/{product_id}")
    def product(product_id: int):
        return store.get_product(product_id)

    @app.get("/api/me")
    def me(current=Depends(user)):
        return {"user": current, "is_admin": current["id"] in config.admin_ids}

    @app.get("/api/orders")
    def orders(current=Depends(user)):
        store.expire_orders()
        return {"orders": store.orders(current["id"])}

    @app.post("/api/orders")
    def create_order(data: OrderInput, current=Depends(user)):
        return store.create_order(current, data.model_dump())

    @app.post("/api/orders/{order_id}/receipt")
    async def receipt(order_id: int, file: Annotated[UploadFile, File()], current=Depends(user)):
        order = store.get_order(order_id, current["id"])
        if order["status"] == "pending_payment":
            return store.order(order)
        if order["status"] != "awaiting_receipt":
            raise ShopError("order_not_awaiting_receipt", 409)
        content = await file.read(MAX_RECEIPT+1)
        path, mime = await run_in_threadpool(save_receipt, content, config.data_dir / "receipts")
        try:
            result = store.attach_receipt(order_id, current["id"], path, mime)
            if store.get_order(order_id, current["id"])["receipt_path"] != path:
                from pathlib import Path
                Path(path).unlink(missing_ok=True)
            return result
        except BaseException:
            from pathlib import Path
            Path(path).unlink(missing_ok=True)
            raise

    @app.post("/api/orders/{order_id}/cancel")
    def cancel(order_id: int, current=Depends(user)):
        return store.decide(order_id, "cancelled", current["id"], buyer=True)

    @app.get("/api/admin/products")
    def admin_products(current=Depends(admin)):
        return {"products": store.products(admin=True)}

    @app.get("/api/admin/discount")
    def discount(current=Depends(admin)):
        return {"percent": store.discount()}

    @app.patch("/api/admin/discount")
    def set_discount(data: DiscountInput, current=Depends(admin)):
        return store.set_discount(data.percent)

    @app.get("/api/admin/categories")
    def categories(current=Depends(admin)):
        return {"categories": store.categories()}

    @app.post("/api/admin/categories")
    def create_category(data: CategoryInput, current=Depends(admin)):
        return store.create_category(data.name)

    @app.patch("/api/admin/categories/{category_id}")
    def rename_category(category_id: int, data: CategoryInput, current=Depends(admin)):
        return store.rename_category(category_id, data.name)

    @app.delete("/api/admin/categories/{category_id}")
    def delete_category(category_id: int, data: Annotated[CategoryDelete | None, Body()] = None, current=Depends(admin)):
        store.delete_category(category_id, data.move_to_id if data else None)
        return {"ok": True}

    @app.post("/api/admin/images")
    async def upload_image(file: Annotated[UploadFile, File()], current=Depends(admin)):
        started = time.perf_counter()
        content = await file.read(MAX_RECEIPT+1)
        name = await run_in_threadpool(save_product_image, content, config.data_dir / "media")
        logger.info("ADMIN_IMAGE processing_ms=%.1f bytes=%d", (time.perf_counter()-started)*1000, len(content))
        return {"image": f"/media/{name}.webp", "thumbnail": f"/media/{name}-thumb.webp"}

    @app.patch("/api/admin/products/{product_id}")
    def patch_product(product_id: int, data: ProductPatch, current=Depends(admin)):
        values = data.model_dump(exclude_unset=True)
        if any(value is None for key, value in values.items() if key != "price"):
            raise ShopError("invalid_fields")
        return store.patch_product(product_id, values)

    @app.delete("/api/admin/products/{product_id}")
    def delete_product(product_id: int, current=Depends(admin)):
        store.delete_product(product_id)
        return {"ok": True}

    @app.middleware("http")
    async def response_headers(request, call_next):
        nonlocal last_catalog_log
        started = time.perf_counter()
        response = await call_next(request)
        elapsed_ms = (time.perf_counter() - started) * 1000
        route = request.scope.get("route")
        route_name = getattr(route, "path", "media" if request.url.path.startswith("/media/") else "unmatched")
        # Route templates exclude customer IDs, query strings, and credentials.
        if route_name == "/api/catalog" and (elapsed_ms >= 500 or time.monotonic() - last_catalog_log >= 60):
            last_catalog_log = time.monotonic()
            logger.info("CATALOG_FETCH duration_ms=%.1f status=%s", elapsed_ms, response.status_code)
        else:
            log = logger.warning if elapsed_ms >= 500 else logger.debug
            log("HTTP_TIMING method=%s route=%s status=%s duration_ms=%.1f", request.method, route_name, response.status_code, elapsed_ms)
        response.headers["Server-Timing"] = f"app;dur={elapsed_ms:.1f}"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable" if request.url.path.startswith("/media/") else "no-store"
        return response

    return app


app = create_app()
