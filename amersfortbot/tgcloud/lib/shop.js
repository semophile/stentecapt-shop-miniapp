import { api, db, EndpointError, InputFile } from 'sdk';
import { and, desc, eq, inArray, isNull, sql } from 'sdk/db';
import {
  adminMessages,
  categories,
  importGroups,
  importSources,
  media,
  orders,
  products,
  settings,
  uploadParts,
  uploadSessions,
} from '../schema.js';
import {
  ADMIN_IDS,
  APP_URL,
  BOT_USERNAME,
  DEFAULT_CATEGORIES,
  DELIVERY_FEE,
  MAX_UPLOAD_BYTES,
  OWNER_USERNAME,
  RESERVATION_SECONDS,
  discountedPrice,
  escapeHtml,
  fail,
  fromBase64,
  isAdmin,
  normalizeCategory,
  parsePost,
  productAppUrl,
  requireAdmin,
  toBase64,
  validMediaBytes,
} from './rules.js';

const ERROR_TEXT = {
  forbidden: 'Доступ ограничен.',
  invalid_category_name: 'Введите название категории до 100 символов.',
  category_exists: 'Категория с таким названием уже существует.',
  category_not_found: 'Категория уже удалена. Обновите список.',
  category_in_use: 'Выберите категорию для переноса товаров.',
  invalid_category_target: 'Выберите другую категорию для переноса.',
  category_target_not_found: 'Категория для переноса не найдена. Обновите список.',
  invalid_discount: 'Введите целый процент скидки от 0 до 100.',
  invalid_price: 'Укажите корректную цену.',
  invalid_fields: 'Проверьте заполненные поля.',
  invalid_images: 'Можно сохранить до 12 фотографий.',
  invalid_image: 'Выберите фотографию в формате JPG, PNG или WebP.',
  invalid_image_url: 'Загрузите фотографию заново.',
  image_not_found: 'Фото не найдено. Загрузите его заново.',
  price_and_photo_required: 'Для публикации укажите цену и добавьте фото.',
  product_not_found: 'Товар удалён или больше не доступен.',
  product_has_active_order: 'По этой вещи есть заказ. Дождитесь завершения его обработки.',
  product_unavailable: 'Эта вещь уже недоступна. Обновите каталог.',
  product_reserved: 'Эта вещь сейчас забронирована.',
  payment_not_configured: 'Реквизиты пока не настроены. Напишите владельцу.',
  invalid_order: 'Проверьте заполненные поля.',
  active_order_exists: 'У вас уже есть заявка на эту вещь. Откройте «Заказы».',
  too_many_active_orders: 'У вас уже есть три активные заявки. Завершите или отмените их в разделе «Заказы».',
  order_not_found: 'Заявка не найдена.',
  order_not_awaiting_receipt: 'Заявка уже обработана или бронь истекла. Обновите раздел «Заказы».',
  invalid_receipt: 'Прикрепите фото или PDF чека.',
  invalid_receipt_format: 'Прикрепите чек в формате JPG, PNG или PDF.',
  receipt_too_large: 'Файл слишком большой. Максимум 10 МБ.',
  invalid_upload: 'Не удалось загрузить файл. Выберите его ещё раз.',
  upload_not_found: 'Загрузка истекла. Выберите файл ещё раз.',
  invalid_upload_state: 'Загрузка завершена некорректно. Попробуйте ещё раз.',
  invalid_requisites: 'Формат: /requisites Банк | Номер карты | Получатель.',
  invalid_status: 'Недопустимый статус товара.',
  start_bot_first: 'Сначала откройте бота и нажмите «Старт», затем повторите загрузку фото.',
  not_found: 'Не удалось выполнить запрос. Обновите приложение.',
  unauthorized: 'Откройте приложение через Telegram.',
};

function now() { return Math.floor(Date.now() / 1000); }

export function endpointError(error) {
  if (error instanceof EndpointError) return error;
  const code = error?.code || 'internal_error';
  const status = Number.isInteger(error?.status) ? error.status : 400;
  return new EndpointError(ERROR_TEXT[code] || 'Не удалось выполнить запрос. Попробуйте ещё раз.', { code, status });
}

export async function ensureInitialized() {
  const marker = await db.select().from(settings).where(eq(settings.key, 'initialized')).get();
  if (marker) return;
  const time = now();
  for (const value of DEFAULT_CATEGORIES) {
    const { name, key } = normalizeCategory(value);
    await db.insert(categories).values({ name, nameKey: key, createdAt: time, updatedAt: time })
      .onConflictDoNothing({ target: categories.nameKey }).run();
  }
  await db.insert(settings).values({ key: 'initialized', value: '1' })
    .onConflictDoNothing({ target: settings.key }).run();
}

export async function getSetting(key, fallback = '') {
  const row = await db.select().from(settings).where(eq(settings.key, key)).get();
  return row?.value ?? fallback;
}

export async function setSetting(key, value) {
  await db.insert(settings).values({ key, value: String(value) })
    .onConflictDoUpdate({ target: settings.key, set: { value: String(value) } }).run();
}

async function paymentSettings() {
  return {
    bank: await getSetting('payment_bank'),
    card: await getSetting('payment_card'),
    recipient: await getSetting('payment_recipient'),
  };
}

async function publicSettings() {
  const payment = await paymentSettings();
  return {
    delivery_fee: DELIVERY_FEE,
    payment_configured: Boolean(payment.bank && payment.card && payment.recipient),
    owner_username: OWNER_USERNAME,
    bot_username: BOT_USERNAME,
    reservation_minutes: 30,
    global_discount_percent: Number(await getSetting('global_discount_percent', '0')) || 0,
  };
}

function imageIdFromToken(value) {
  const match = typeof value === 'string' && /^tgmedia:(\d+)(?:\?thumb=1)?$/u.exec(value);
  return match ? Number(match[1]) : null;
}

function productView(row, discount, admin = false) {
  const original = row.price == null ? null : Number(row.price);
  const effective = discountedPrice(original, discount);
  const ids = Array.isArray(row.images) ? row.images : [];
  const result = {
    id: Number(row.id),
    title: row.title,
    description: row.description || '',
    category: row.category || 'Другое',
    size: row.size || '',
    measurements: row.measurements || '',
    price: admin ? original : effective,
    original_price: original,
    effective_price: effective,
    discount_percent: discount,
    images: ids.map((id) => `tgmedia:${id}`),
    thumbnails: ids.map((id) => `tgmedia:${id}?thumb=1`),
    status: row.status,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    deleted_at: row.deletedAt,
  };
  return result;
}

function orderView(row) {
  return {
    id: Number(row.id),
    user_id: Number(row.userId),
    username: row.username || '',
    product_id: Number(row.productId),
    product_title: row.productTitle,
    product_size: row.productSize || '',
    product_price: Number(row.productPrice),
    delivery_fee: Number(row.deliveryFee),
    total: Number(row.total),
    payment: row.payment,
    full_name: row.fullName,
    phone: row.phone,
    city: row.city,
    ozon_address: row.ozonAddress,
    email: row.email || '',
    status: row.status,
    has_receipt: Boolean(row.receiptFileId || row.receiptBytes),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    expires_at: row.expiresAt,
  };
}

async function orderById(orderId, userId = null) {
  const row = await db.select().from(orders).where(userId == null
    ? eq(orders.id, Number(orderId))
    : and(eq(orders.id, Number(orderId)), eq(orders.userId, Number(userId)))).get();
  if (!row) fail('order_not_found', 404);
  return row;
}

async function productById(productId) {
  return db.select().from(products).where(and(eq(products.id, Number(productId)), isNull(products.deletedAt))).get();
}

async function categoryName(value) {
  const { name, key } = normalizeCategory(value);
  const found = await db.select().from(categories).where(eq(categories.nameKey, key)).get();
  if (found) return found.name;
  await db.insert(categories).values({ name, nameKey: key, createdAt: now(), updatedAt: now() })
    .onConflictDoNothing({ target: categories.nameKey }).run();
  const duplicate = await db.select().from(categories).where(eq(categories.nameKey, key)).get();
  if (duplicate) return duplicate.name;
  fail('invalid_category_name');
}

export async function listCategories() {
  await ensureInitialized();
  const rows = await db.all(sql`SELECT c.id, c.name, count(p.id) AS product_count
    FROM categories c LEFT JOIN products p ON p.category = c.name AND p.deleted_at IS NULL
    GROUP BY c.id ORDER BY c.id`);
  return rows.map((row) => ({ id: Number(row.id), name: row.name, product_count: Number(row.product_count) }));
}

export async function getCatalog() {
  await ensureInitialized();
  await expireOrders();
  const [rows, settingsView] = await Promise.all([
    db.select().from(products)
      .where(and(eq(products.status, 'available'), isNull(products.deletedAt)))
      .orderBy(desc(products.createdAt), desc(products.id)).all(),
    publicSettings(),
  ]);
  const categoryRows = await db.select().from(categories).orderBy(categories.id).all();
  const percent = settingsView.global_discount_percent;
  return {
    products: rows.map((row) => productView(row, percent)),
    categories: categoryRows.map((row) => row.name),
    settings: settingsView,
  };
}

export async function getProduct(productId, admin = false) {
  await ensureInitialized();
  const row = await productById(productId);
  if (!row || (!admin && !['available', 'reserved', 'sold'].includes(row.status))) fail('product_not_found', 404);
  return productView(row, Number(await getSetting('global_discount_percent', '0')) || 0, admin);
}

export async function getMediaData(mediaId, thumb = false, user = null) {
  const row = await db.select().from(media).where(eq(media.id, Number(mediaId))).get();
  if (!row) fail('image_not_found', 404);
  const usage = await db.get(sql`SELECT p.status, p.deleted_at FROM products p, json_each(p.images) i
    WHERE CAST(i.value AS INTEGER) = ${Number(mediaId)} LIMIT 1`);
  if (!usage || usage.deleted_at != null || (!isAdmin(user) && !['available', 'reserved', 'sold'].includes(usage.status))) fail('image_not_found', 404);
  const fileId = thumb ? row.thumbFileId : row.fileId;
  const bytes = await api.getFileContent(fileId);
  return { data: `data:${row.mime};base64,${toBase64(bytes)}` };
}

export async function listAdminProducts() {
  await ensureInitialized();
  const discount = Number(await getSetting('global_discount_percent', '0')) || 0;
  const rows = await db.select().from(products).where(isNull(products.deletedAt))
    .orderBy(desc(products.createdAt), desc(products.id)).all();
  return { products: rows.map((row) => productView(row, discount, true)) };
}

export async function getDiscount() {
  await ensureInitialized();
  return { percent: Number(await getSetting('global_discount_percent', '0')) || 0 };
}

export async function setDiscount(value) {
  if (!Number.isInteger(value) || value < 0 || value > 100) fail('invalid_discount');
  await setSetting('global_discount_percent', value);
  return { percent: value };
}

export async function createCategory(value) {
  const { name, key } = normalizeCategory(value);
  const existing = await db.select().from(categories).where(eq(categories.nameKey, key)).get();
  if (existing) fail('category_exists', 409);
  const createdAt = now();
  const rows = await db.insert(categories).values({ name, nameKey: key, createdAt, updatedAt: createdAt })
    .onConflictDoNothing({ target: categories.nameKey }).returning().run();
  if (!rows[0]) fail('category_exists', 409);
  return { id: Number(rows[0].id), name: rows[0].name, product_count: 0 };
}

export async function renameCategory(categoryId, value) {
  const current = await db.select().from(categories).where(eq(categories.id, Number(categoryId))).get();
  if (!current) fail('category_not_found', 404);
  const { name, key } = normalizeCategory(value);
  const duplicate = await db.select().from(categories).where(eq(categories.nameKey, key)).get();
  if (duplicate && Number(duplicate.id) !== Number(categoryId)) fail('category_exists', 409);
  await db.update(categories).set({ name, nameKey: key, updatedAt: now() }).where(eq(categories.id, Number(categoryId))).run();
  await db.update(products).set({ category: name, updatedAt: now() })
    .where(and(eq(products.category, current.name), isNull(products.deletedAt))).run();
  const result = (await listCategories()).find((item) => item.id === Number(categoryId));
  return result || { id: Number(categoryId), name, product_count: 0 };
}

export async function deleteCategory(categoryId, moveToId = null) {
  const current = await db.select().from(categories).where(eq(categories.id, Number(categoryId))).get();
  if (!current) fail('category_not_found', 404);
  let target = null;
  if (moveToId != null) {
    if (Number(moveToId) === Number(categoryId)) fail('invalid_category_target');
    target = await db.select().from(categories).where(eq(categories.id, Number(moveToId))).get();
    if (!target) fail('category_target_not_found', 404);
  }
  const count = await db.get(sql`SELECT count(*) AS n FROM products WHERE category = ${current.name} AND deleted_at IS NULL`);
  if (Number(count?.n || 0) > 0 && !target) fail('category_in_use', 409);
  if (target) await db.update(products).set({ category: target.name, updatedAt: now() })
    .where(and(eq(products.category, current.name), isNull(products.deletedAt))).run();
  await db.delete(categories).where(eq(categories.id, Number(categoryId))).run();
  return { ok: true };
}

export async function updateProduct(productId, body) {
  const allowed = new Set(['title', 'description', 'category', 'size', 'measurements', 'price', 'status', 'images']);
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !allowed.has(key))) fail('invalid_fields');
  const current = await productById(productId);
  if (!current) fail('product_not_found', 404);
  if (['reserved', 'sold'].includes(current.status)) fail('product_has_active_order', 409);
  const patch = {};
  for (const field of ['title', 'description', 'category', 'size', 'measurements']) {
    if (Object.hasOwn(body, field)) {
      if (typeof body[field] !== 'string') fail('invalid_fields');
      const value = body[field].trim();
      const limits = { title: 200, description: 4000, category: 100, size: 40, measurements: 300 };
      if ((field === 'title' || field === 'category') && !value) fail('invalid_fields');
      if (value.length > limits[field]) fail('invalid_fields');
      patch[field] = field === 'category' ? await categoryName(value) : value;
    }
  }
  if (Object.hasOwn(body, 'price')) {
    if (body.price !== null && (!Number.isInteger(body.price) || body.price < 1 || body.price > 10000000)) fail('invalid_price');
    patch.price = body.price;
  }
  if (Object.hasOwn(body, 'status')) {
    if (!['draft', 'available', 'hidden'].includes(body.status)) fail('invalid_status');
    patch.status = body.status;
  }
  if (Object.hasOwn(body, 'images')) {
    if (!Array.isArray(body.images) || body.images.length > 12) fail('invalid_images');
    const ids = body.images.map(imageIdFromToken);
    if (ids.some((id) => !id) || new Set(ids).size !== ids.length) fail('invalid_image_url');
    for (const id of ids) if (!await db.select().from(media).where(eq(media.id, id)).get()) fail('image_not_found', 404);
    patch.images = ids;
  }
  const nextPrice = Object.hasOwn(patch, 'price') ? patch.price : current.price;
  const nextImages = Object.hasOwn(patch, 'images') ? patch.images : current.images;
  const nextStatus = patch.status || current.status;
  if (nextStatus === 'available' && (!(Number(nextPrice) > 0) || !nextImages?.length)) fail('price_and_photo_required');
  if (Object.keys(patch).length) await db.update(products).set({ ...patch, updatedAt: now() })
    .where(eq(products.id, Number(productId))).run();
  return getProduct(productId, true);
}

export async function removeProduct(productId) {
  const row = await productById(productId);
  if (!row) fail('product_not_found', 404);
  if (row.status === 'reserved') fail('product_has_active_order', 409);
  await db.update(products).set({ status: 'hidden', deletedAt: now(), updatedAt: now() })
    .where(eq(products.id, Number(productId))).run();
  return { ok: true };
}

async function activeOrders(userId) {
  const rows = await db.select().from(orders).where(and(
    eq(orders.userId, Number(userId)),
    inArray(orders.status, ['awaiting_receipt', 'pending_payment', 'paid']),
  )).all();
  return rows;
}

function buyerOrderText(order, receiptAttached = false) {
  const heading = receiptAttached ? `🧾 <b>Чек по заявке №${order.id} получен.</b>` : `<b>Новая заявка №${order.id}</b>`;
  const productUrl = productAppUrl(order.productId);
  const buyer = order.username ? `@${escapeHtml(order.username)}` : escapeHtml(order.fullName);
  return `${heading}\n\n👤 Покупатель: ${buyer}\n🆔 ID: <code>${order.userId}</code>\n\n🛍️ Товар: <a href="${productUrl}">${escapeHtml(order.productTitle)} (ID ${order.productId})</a>${order.productSize ? ` · ${escapeHtml(order.productSize)}` : ''}\n💰 Цена: ${order.productPrice} ₽ + ${order.deliveryFee} ₽ доставка = <b>${order.total} ₽</b>\n\n📦 <b>Данные доставки:</b>\n${escapeHtml(order.fullName)}\n${escapeHtml(order.phone)}\n${escapeHtml(order.city)}\n${escapeHtml(order.ozonAddress)}${order.email ? `\n${escapeHtml(order.email)}` : ''}${receiptAttached ? '\n\nПроверьте чек и подтвердите оплату.' : '\n\nОжидается подтверждение оплаты покупателем.'}`;
}

function orderKeyboard(order, allowDecision) {
  const rows = [];
  if (allowDecision) rows.push([
    { text: '✅ Оплата подтверждена', callback_data: `order:paid:${order.id}` },
    { text: '❌ Отклонить', callback_data: `order:rejected:${order.id}` },
  ]);
  rows.push([{ text: 'Открыть товар', web_app: { url: productAppUrl(order.productId) } }]);
  return { inline_keyboard: rows };
}

async function saveAdminMessage(orderId, adminId, sent, mediaKind = 'text') {
  if (!sent?.message_id) return;
  await db.insert(adminMessages).values({ orderId, chatId: adminId, messageId: sent.message_id, mediaKind })
    .onConflictDoNothing().run().catch(() => {});
}

async function notifyAdminOrder(order, adminId, receiptBytes = null, fileId = null, mime = '', receiptType = '') {
  let sent;
  const text = buyerOrderText(order, Boolean(receiptBytes || fileId));
  const markup = orderKeyboard(order, Boolean(receiptBytes || fileId));
  if (receiptBytes || fileId) {
    const isPdf = mime === 'application/pdf';
    const isDocument = isPdf || receiptType === 'document';
    const file = receiptBytes
      ? new InputFile(receiptBytes, isPdf ? 'receipt.pdf' : 'receipt.jpg', { type: mime || (isPdf ? 'application/pdf' : 'image/jpeg') })
      : fileId;
    const params = { chat_id: adminId, caption: text.slice(0, 1024), parse_mode: 'HTML', reply_markup: markup };
    sent = isDocument
      ? await api.sendDocument({ ...params, document: file })
      : await api.sendPhoto({ ...params, photo: file });
    await saveAdminMessage(order.id, adminId, sent, isDocument ? 'document' : 'photo');
    return sent;
  }
  sent = await api.sendMessage({ chat_id: adminId, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: orderKeyboard(order, false) });
  await saveAdminMessage(order.id, adminId, sent, 'text');
  return sent;
}

async function notifyAdminsOrder(order, withReceipt = false) {
  for (const adminId of ADMIN_IDS) {
    try {
      await notifyAdminOrder(order, adminId, withReceipt ? order.receiptBytes : null,
        withReceipt ? order.receiptFileId : null, order.receiptMime || '', order.receiptType || '');
    } catch (error) {
      console.warn('ADMIN_NOTICE_FAILED', { code: error?.code || 'BOT_API', orderId: order.id, recipient: adminId });
    }
  }
}

async function notifyBuyer(order, text) {
  try { await api.sendMessage({ chat_id: order.userId, text, parse_mode: 'HTML' }); }
  catch (error) { console.warn('BUYER_NOTICE_FAILED', { code: error?.code || 'BOT_API', orderId: order.id }); }
}

export async function expireOrders() {
  const cutoff = now();
  const due = await db.select().from(orders).where(and(eq(orders.status, 'awaiting_receipt'), sql`${orders.expiresAt} <= ${cutoff}`)).all();
  for (const row of due) {
    await db.update(orders).set({ status: 'expired', updatedAt: cutoff })
      .where(and(eq(orders.id, row.id), eq(orders.status, 'awaiting_receipt'))).run();
    await db.update(products).set({ status: 'available', updatedAt: cutoff })
      .where(and(eq(products.id, row.productId), eq(products.status, 'reserved'))).run();
    await notifyBuyer(row, `Заявка №${row.id}: бронь истекла. Если вы уже перевели деньги, сразу напишите @${OWNER_USERNAME}.`);
  }
}

export async function listOrders(userId) {
  await expireOrders();
  const rows = await db.select().from(orders).where(eq(orders.userId, Number(userId)))
    .orderBy(desc(orders.createdAt), desc(orders.id)).limit(100).all();
  return { orders: rows.map(orderView) };
}

export async function createOrder(user, body) {
  const data = body && typeof body === 'object' ? body : {};
  const fullName = typeof data.full_name === 'string' ? data.full_name.trim() : '';
  const phone = typeof data.phone === 'string' ? data.phone.replace(/[^\d+]/gu, '') : '';
  const city = typeof data.city === 'string' ? data.city.trim() : '';
  const ozonAddress = typeof data.ozon_address === 'string' ? data.ozon_address.trim() : '';
  const email = typeof data.email === 'string' ? data.email.trim() : '';
  const requestKey = typeof data.request_key === 'string' ? data.request_key : '';
  if (!Number.isInteger(Number(data.product_id)) || !fullName || fullName.length > 120 || fullName.split(/\s+/u).length < 2
    || phone.replace(/\D/gu, '').length < 10 || phone.replace(/\D/gu, '').length > 15
    || city.length < 2 || city.length > 80 || ozonAddress.length < 5 || ozonAddress.length > 160
    || email.length > 100 || (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email))
    || !/^[A-Za-z0-9-]{8,80}$/u.test(requestKey)) fail('invalid_order');
  const existing = await db.select().from(orders).where(and(eq(orders.userId, Number(user.id)), eq(orders.requestKey, requestKey))).get();
  if (existing) return orderView(existing);
  await expireOrders();
  const active = await activeOrders(user.id);
  if (active.some((item) => Number(item.productId) === Number(data.product_id))) fail('active_order_exists', 409);
  if (active.filter((item) => ['awaiting_receipt', 'pending_payment'].includes(item.status)).length >= 3) fail('too_many_active_orders', 409);
  const product = await productById(data.product_id);
  if (!product || product.status !== 'available') fail(product?.status === 'reserved' ? 'product_reserved' : 'product_unavailable', 409);
  if (!Number.isInteger(Number(product.price)) || Number(product.price) < 1) fail('product_unavailable', 409);
  const payment = await paymentSettings();
  if (!payment.bank || !payment.card || !payment.recipient) fail('payment_not_configured', 409);
  const percent = Number(await getSetting('global_discount_percent', '0')) || 0;
  const price = discountedPrice(Number(product.price), percent);
  const time = now();
  let created;
  try {
    created = await db.insert(orders).values({
      userId: Number(user.id), username: user.username || '', requestKey,
      productId: Number(product.id), productTitle: product.title, productSize: product.size || '',
      productPrice: price, deliveryFee: DELIVERY_FEE, total: price + DELIVERY_FEE, payment,
      fullName, phone, city, ozonAddress, email, status: 'awaiting_receipt',
      createdAt: time, updatedAt: time, expiresAt: time + RESERVATION_SECONDS,
    }).returning().run();
  } catch {
    const idempotent = await db.select().from(orders).where(and(eq(orders.userId, Number(user.id)), eq(orders.requestKey, requestKey))).get();
    if (idempotent) return orderView(idempotent);
    fail('product_unavailable', 409);
  }
  const row = created[0];
  const reservation = await db.update(products).set({ status: 'reserved', updatedAt: time })
    .where(and(eq(products.id, Number(product.id)), eq(products.status, 'available'), isNull(products.deletedAt))).run();
  if (reservation.rowsAffected !== 1) {
    await db.delete(orders).where(eq(orders.id, row.id)).run();
    fail('product_unavailable', 409);
  }
  await notifyAdminsOrder(row, false);
  const amount = `${price} ₽ + ${DELIVERY_FEE} ₽ доставка = ${price + DELIVERY_FEE} ₽`;
  await api.sendMessage({
    chat_id: Number(user.id),
    text: `💰 <b>Заявка №${row.id}</b>\n\n${escapeHtml(row.productTitle)}${row.productSize ? ` · ${escapeHtml(row.productSize)}` : ''}\nК оплате: <b>${amount}</b>\n\nРеквизиты: ${escapeHtml(payment.bank)}\nКарта: <code>${escapeHtml(payment.card)}</code>\nПолучатель: ${escapeHtml(payment.recipient)}\n\nКогда оплатите, приложите фото или PDF чека в заказе.`,
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [[{ text: 'Открыть заказ', web_app: { url: `${APP_URL}?order=${row.id}` } }]] },
  }).catch((error) => console.warn('PAYMENT_NOTICE_FAILED', { code: error?.code || 'BOT_API', orderId: row.id }));
  return orderView(row);
}

export async function cancelOrder(orderId, userId) {
  const row = await orderById(orderId, userId);
  if (row.status === 'expired') return orderView(row);
  if (row.status !== 'awaiting_receipt') fail('order_not_awaiting_receipt', 409);
  const time = now();
  await db.update(orders).set({ status: 'cancelled', updatedAt: time })
    .where(and(eq(orders.id, row.id), eq(orders.status, 'awaiting_receipt'))).run();
  await db.update(products).set({ status: 'available', updatedAt: time })
    .where(and(eq(products.id, row.productId), eq(products.status, 'reserved'))).run();
  await notifyBuyer(row, `Заявка №${row.id} отменена, вещь снова доступна.`);
  return orderView({ ...row, status: 'cancelled', updatedAt: time });
}

export async function attachReceiptFromApp(orderId, userId, bytes, mime, filename) {
  const row = await orderById(orderId, userId);
  if (row.status === 'pending_payment') return orderView(row);
  if (row.status !== 'awaiting_receipt' || row.expiresAt <= now()) fail('order_not_awaiting_receipt', 409);
  if (!validMediaBytes(bytes, mime, 'receipt')) fail('invalid_receipt_format');
  const receiptType = mime === 'application/pdf' ? 'document' : 'photo';
  const updated = { ...row, status: 'pending_payment', receiptBytes: bytes, receiptMime: mime, receiptType, updatedAt: now() };
  await db.update(orders).set({ status: 'pending_payment', receiptBytes: bytes, receiptMime: mime, receiptType, updatedAt: updated.updatedAt })
    .where(and(eq(orders.id, row.id), eq(orders.status, 'awaiting_receipt'))).run();
  await notifyAdminsOrder(updated, true);
  const adminsWithMessages = await db.get(sql`SELECT count(DISTINCT chat_id) AS n FROM admin_messages
    WHERE order_id = ${row.id} AND media_kind IN ('photo', 'document')`);
  if (Number(adminsWithMessages?.n || 0) >= ADMIN_IDS.size) await db.update(orders).set({ receiptBytes: null }).where(eq(orders.id, row.id)).run();
  await notifyBuyer(row, `🧾 Чек по заявке №${row.id} получен. Владелец проверит оплату и напишет вам.`);
  return orderView(updated);
}

export async function attachReceiptFromBot(order, fileId, mime, receiptType = 'document') {
  if (order.status !== 'awaiting_receipt' || order.expiresAt <= now()) fail('order_not_awaiting_receipt', 409);
  await db.update(orders).set({ status: 'pending_payment', receiptFileId: fileId, receiptMime: mime, receiptType, updatedAt: now() })
    .where(and(eq(orders.id, order.id), eq(orders.status, 'awaiting_receipt'))).run();
  const updated = { ...order, status: 'pending_payment', receiptFileId: fileId, receiptMime: mime, receiptType, updatedAt: now() };
  await notifyAdminsOrder(updated, true);
  await notifyBuyer(order, `🧾 Чек по заявке №${order.id} получен. Владелец проверит оплату и напишет вам.`);
  return updated;
}

export async function decideOrder(orderId, decision, actor, privateChat = true) {
  if (!isAdmin(actor) || !privateChat) fail('forbidden', 403);
  if (!['paid', 'rejected'].includes(decision)) fail('invalid_order');
  const row = await orderById(orderId);
  if (row.status === decision) return orderView(row);
  if (row.status !== 'pending_payment') fail('order_not_awaiting_receipt', 409);
  const time = now();
  await db.update(orders).set({ status: decision, updatedAt: time })
    .where(and(eq(orders.id, row.id), eq(orders.status, 'pending_payment'))).run();
  await db.update(products).set({ status: decision === 'paid' ? 'sold' : 'available', updatedAt: time })
    .where(eq(products.id, row.productId)).run();
  const message = decision === 'paid'
    ? `✅ Оплата по заявке №${row.id} подтверждена. Ваша вещь готовится к отправке.`
    : `Оплата по заявке №${row.id} не подтверждена. Свяжитесь с @${OWNER_USERNAME} для уточнения.`;
  await notifyBuyer(row, message);
  const stored = await db.select().from(adminMessages).where(eq(adminMessages.orderId, row.id)).all();
  for (const adminMessage of stored) {
    const keyboard = orderKeyboard({ ...row, productId: row.productId }, false);
    const text = `${decision === 'paid' ? '✅ Оплата подтверждена, покупатель уведомлён.' : '❌ Заявка отклонена.'}\n\n${buyerOrderText(row, true)}`.slice(0, 1024);
    try {
      if (adminMessage.mediaKind === 'photo') await api.editMessageCaption({ chat_id: adminMessage.chatId, message_id: adminMessage.messageId, caption: text, parse_mode: 'HTML', reply_markup: keyboard });
      else if (adminMessage.mediaKind === 'document') await api.editMessageCaption({ chat_id: adminMessage.chatId, message_id: adminMessage.messageId, caption: text, parse_mode: 'HTML', reply_markup: keyboard });
      else await api.editMessageText({ chat_id: adminMessage.chatId, message_id: adminMessage.messageId, text: text.slice(0, 4096), parse_mode: 'HTML', reply_markup: keyboard });
    } catch (error) { console.warn('ADMIN_MESSAGE_UPDATE_FAILED', { code: error?.code || 'BOT_API', orderId: row.id }); }
  }
  return orderView({ ...row, status: decision, updatedAt: time });
}

export async function confirmAdminCanStart(chatId) {
  if (!isAdmin({ id: chatId })) return;
  const pending = await db.select().from(orders)
    .where(inArray(orders.status, ['awaiting_receipt', 'pending_payment'])).orderBy(desc(orders.createdAt)).limit(30).all();
  for (const order of pending) {
    const existing = await db.select().from(adminMessages).where(and(
      eq(adminMessages.orderId, order.id), eq(adminMessages.chatId, Number(chatId)),
      order.status === 'pending_payment' ? inArray(adminMessages.mediaKind, ['photo', 'document']) : eq(adminMessages.mediaKind, 'text'),
    )).get();
    if (existing) continue;
    try {
      await notifyAdminOrder(order, Number(chatId), order.receiptBytes, order.receiptFileId, order.receiptMime || '', order.receiptType || '');
    } catch (error) { console.warn('PENDING_ADMIN_NOTICE_FAILED', { code: error?.code || 'BOT_API', orderId: order.id }); }
  }
}

async function storePhotoFileIds(photos, mime = 'image/jpeg') {
  if (!Array.isArray(photos) || !photos.length) fail('invalid_image');
  const thumbFileId = photos[0]?.file_id;
  const fileId = photos.at(-1)?.file_id || thumbFileId;
  if (!fileId || !thumbFileId) fail('invalid_image');
  const existing = await db.select().from(media).where(eq(media.fileId, fileId)).get();
  if (existing) return Number(existing.id);
  const inserted = await db.insert(media).values({ fileId, thumbFileId, mime, createdAt: now() }).returning().run();
  return Number(inserted[0].id);
}

async function messagePhoto(message) {
  if (Array.isArray(message.photo) && message.photo.length) return storePhotoFileIds(message.photo);
  if (message.document && /^image\/(jpeg|png|webp)$/u.test(message.document.mime_type || '')) {
    return storePhotoFileIds([{ file_id: message.document.file_id }], message.document.mime_type);
  }
  return null;
}

async function insertDraft(parsed, sourceKey, imageIds = []) {
  const duplicate = sourceKey ? await db.select().from(products).where(eq(products.sourceKey, sourceKey)).get() : null;
  if (duplicate) return { product: duplicate, duplicate: true };
  const category = await categoryName(parsed.category || 'Другое');
  const time = now();
  const inserted = await db.insert(products).values({
    sourceKey: sourceKey || null,
    title: parsed.title || 'Новая вещь', description: parsed.description || '', category,
    size: parsed.size || '', measurements: parsed.measurements || '', price: parsed.price ?? null,
    images: imageIds, status: 'draft', createdAt: time, updatedAt: time,
  }).returning().run();
  return { product: inserted[0], duplicate: false };
}

function originKey(message) {
  const origin = message.forward_origin;
  if (origin?.type === 'channel' && origin.chat?.id != null && origin.message_id != null) {
    return `channel:${origin.chat.id}:${origin.message_id}`;
  }
  const legacy = message.forward_from_chat;
  if (legacy?.type === 'channel' && legacy.id != null && message.forward_from_message_id != null) {
    return `channel:${legacy.id}:${message.forward_from_message_id}`;
  }
  return null;
}

export async function importAdminMessage(message, user, { notify = true, cleanDescription = false } = {}) {
  requireAdmin(user);
  const caption = message.caption || message.text || '';
  const parsed = parsePost(caption);
  if (cleanDescription) parsed.description = '';
  const source = originKey(message);
  const groupKey = message.media_group_id
    ? `album:${message.chat.id}:${message.media_group_id}`
    : source ? `source:${source}` : `message:${message.chat.id}:${message.message_id}`;
  const photoId = await messagePhoto(message);
  if (photoId == null && !message.text) return null;

  let product = await db.select().from(importGroups).where(eq(importGroups.groupKey, groupKey)).get();
  let productId = product?.productId ? Number(product.productId) : null;
  if (!productId && source) {
    const alias = await db.select().from(importSources).where(eq(importSources.sourceKey, source)).get();
    if (alias) productId = Number(alias.productId);
  }

  if (productId) {
    const existing = await productById(productId);
    if (!existing) productId = null;
    else if (photoId != null) {
      const images = Array.isArray(existing.images) ? existing.images : [];
      if (!images.includes(photoId) && images.length < 12) {
        await db.update(products).set({ images: [...images, photoId], updatedAt: now() }).where(eq(products.id, productId)).run();
      }
    }
  }

  if (!productId && photoId == null) {
    const result = await insertDraft(parsed, groupKey, []);
    productId = Number(result.product.id);
  } else if (!productId && photoId != null) {
    const result = await insertDraft(parsed, groupKey, [photoId]);
    productId = Number(result.product.id);
    if (result.duplicate) {
      if (notify) await api.sendMessage({
        chat_id: Number(user.id), text: 'Этот пост уже добавлен. Данные карточки сохранены без изменений.',
        reply_markup: { inline_keyboard: [[{ text: 'Открыть карточку', web_app: { url: `${APP_URL}?admin=1&product=${productId}` } }]] },
      }).catch(() => {});
      return { product_id: productId, duplicate: true };
    }
  }

  const existingGroup = await db.select().from(importGroups).where(eq(importGroups.groupKey, groupKey)).get();
  if (!existingGroup) await db.insert(importGroups).values({ groupKey, productId, caption, createdAt: now() }).run();
  else await db.update(importGroups).set({ productId, caption: caption || existingGroup.caption }).where(eq(importGroups.groupKey, groupKey)).run();
  if (source) await db.insert(importSources).values({ sourceKey: source, productId, createdAt: now() })
    .onConflictDoNothing({ target: importSources.sourceKey }).run();

  const productRow = await productById(productId);
  const button = [{ text: 'Редактировать карточку', web_app: { url: `${APP_URL}?admin=1&product=${productId}` } }];
  if (notify && (!existingGroup || !message.media_group_id)) {
    await api.sendMessage({
      chat_id: Number(user.id),
      text: `${existingGroup ? 'Пост уже есть в каталоге' : 'Пост принят, создан черновик'} №${productId}: <b>${escapeHtml(productRow?.title || parsed.title)}</b>. Укажите цену и опубликуйте в мини-приложении.`,
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [button] },
    }).catch((error) => console.warn('IMPORT_NOTICE_FAILED', { code: error?.code || 'BOT_API', productId }));
  }
  return { product_id: productId, duplicate: false };
}

export async function createTextDraftFromBot(message, user) {
  requireAdmin(user);
  return importAdminMessage(message, user);
}

export async function listRecentProducts() {
  const rows = await db.select().from(products).where(isNull(products.deletedAt))
    .orderBy(desc(products.createdAt), desc(products.id)).limit(30).all();
  return rows;
}

export async function updatePaymentSettings(commandText) {
  const pieces = commandText.split('|').map((part) => part.trim());
  if (pieces.length !== 3 || pieces.some((part) => !part || part.length > 150)
    || pieces[1].replace(/\D/gu, '').length < 12 || pieces[1].replace(/\D/gu, '').length > 19) fail('invalid_requisites');
  for (const [key, value] of [['bank', pieces[0]], ['card', pieces[1]], ['recipient', pieces[2]]]) {
    await setSetting(`payment_${key}`, value);
  }
  return paymentSettings();
}

export async function paymentStatus() {
  const payment = await paymentSettings();
  return { configured: Boolean(payment.bank && payment.card && payment.recipient), bank: payment.bank, card_last4: payment.card.slice(-4), recipient: payment.recipient };
}

async function createProductPhoto(bytes, mime, adminId, filename) {
  let sent;
  try {
    sent = await api.sendPhoto({ chat_id: Number(adminId), photo: new InputFile(bytes, filename || 'product.jpg', { type: mime }) });
  } catch {
    fail('start_bot_first', 400, 'Сначала откройте бота и нажмите «Старт», затем повторите загрузку фото.');
  }
  const id = await storePhotoFileIds(sent.photo, 'image/jpeg');
  try { await api.deleteMessage({ chat_id: Number(adminId), message_id: sent.message_id }); } catch { /* The file_id remains usable if cleanup fails. */ }
  return { image: `tgmedia:${id}`, thumbnail: `tgmedia:${id}?thumb=1` };
}

async function recordReceiptMedia(orderId, adminId, bytes, fileId, mime) {
  const row = await orderById(orderId);
  if (row.status === 'pending_payment') return orderView(row);
  if (row.status !== 'awaiting_receipt' || row.expiresAt <= now()) fail('order_not_awaiting_receipt', 409);
  const updatedAt = now();
  const receiptType = mime === 'application/pdf' ? 'document' : 'photo';
  await db.update(orders).set({ status: 'pending_payment', receiptFileId: fileId, receiptMime: mime, receiptType, receiptBytes: bytes, updatedAt })
    .where(and(eq(orders.id, row.id), eq(orders.status, 'awaiting_receipt'))).run();
  const updated = { ...row, status: 'pending_payment', receiptFileId: fileId, receiptMime: mime, receiptType, receiptBytes: bytes, updatedAt };
  await notifyAdminsOrder(updated, true);
  await notifyBuyer(row, `🧾 Чек по заявке №${row.id} получен. Владелец проверит оплату и напишет вам.`);
  return orderView(updated);
}

export async function startUpload(user, input) {
  const purpose = input?.purpose;
  if (!['image', 'receipt'].includes(purpose)) fail('invalid_upload');
  if (purpose === 'image') requireAdmin(user);
  if (purpose === 'receipt') {
    if (!Number.isInteger(Number(input.target_id))) fail('order_not_found', 404);
    const order = await orderById(input.target_id, user.id);
    if (order.status !== 'awaiting_receipt' || order.expiresAt <= now()) fail('order_not_awaiting_receipt', 409);
  }
  const mime = typeof input.mime === 'string' ? input.mime : '';
  const totalParts = Number(input.total_parts);
  const size = Number(input.size);
  if (!Number.isInteger(totalParts) || totalParts < 1 || totalParts > 48 || !Number.isInteger(size) || size < 1 || size > MAX_UPLOAD_BYTES) fail('invalid_upload');
  if (purpose === 'image' && !['image/jpeg', 'image/png', 'image/webp'].includes(mime)) fail('invalid_image');
  if (purpose === 'receipt' && !['image/jpeg', 'image/png', 'application/pdf'].includes(mime)) fail('invalid_receipt_format');
  await db.run(sql`DELETE FROM upload_parts WHERE upload_id IN (
    SELECT upload_id FROM upload_sessions WHERE created_at < ${now() - 1800}
  )`);
  await db.delete(uploadSessions).where(sql`${uploadSessions.createdAt} < ${now() - 1800}`).run();
  const uploadId = crypto.randomUUID();
  await db.insert(uploadSessions).values({
    uploadId, ownerId: Number(user.id), purpose,
    targetId: input.target_id ? Number(input.target_id) : null,
    filename: String(input.filename || (purpose === 'image' ? 'product.jpg' : 'receipt')) .slice(0, 120),
    mime, size, totalParts, createdAt: now(),
  }).run();
  return { upload_id: uploadId };
}

export async function addUploadPart(user, input) {
  const session = await db.select().from(uploadSessions).where(eq(uploadSessions.uploadId, input?.upload_id || '')).get();
  if (!session || Number(session.ownerId) !== Number(user.id) || session.createdAt < now() - 1800) fail('upload_not_found', 404);
  const partIndex = Number(input.part_index);
  const bytes = fromBase64(input.data);
  if (!Number.isInteger(partIndex) || partIndex < 0 || partIndex >= session.totalParts || bytes.length > 300 * 1024) fail('invalid_upload');
  await db.insert(uploadParts).values({ uploadId: session.uploadId, partIndex, bytes })
    .onConflictDoNothing().run();
  return { ok: true };
}

async function assembleUpload(session) {
  const parts = await db.select().from(uploadParts).where(eq(uploadParts.uploadId, session.uploadId)).orderBy(uploadParts.partIndex).all();
  if (parts.length !== Number(session.totalParts) || parts.some((part, index) => Number(part.partIndex) !== index)) fail('invalid_upload_state', 409);
  const size = parts.reduce((sum, part) => sum + part.bytes.length, 0);
  if (size !== Number(session.size) || size > MAX_UPLOAD_BYTES) fail(session.purpose === 'image' ? 'invalid_image' : 'receipt_too_large', 413);
  const bytes = new Uint8Array(size);
  let cursor = 0;
  for (const part of parts) { bytes.set(part.bytes, cursor); cursor += part.bytes.length; }
  if (!validMediaBytes(bytes, session.mime, session.purpose)) fail(session.purpose === 'image' ? 'invalid_image' : 'invalid_receipt_format');
  return bytes;
}

export async function finishUpload(user, input) {
  const session = await db.select().from(uploadSessions).where(eq(uploadSessions.uploadId, input?.upload_id || '')).get();
  if (!session || Number(session.ownerId) !== Number(user.id) || session.createdAt < now() - 1800) fail('upload_not_found', 404);
  const bytes = await assembleUpload(session);
  let result;
  if (session.purpose === 'image') result = await createProductPhoto(bytes, session.mime, user.id, session.filename);
  else result = await recordReceiptMedia(session.targetId, user.id, bytes, null, session.mime);
  await db.delete(uploadParts).where(eq(uploadParts.uploadId, session.uploadId)).run();
  await db.delete(uploadSessions).where(eq(uploadSessions.uploadId, session.uploadId)).run();
  return result;
}

export async function adminMenu(chatId) {
  if (!isAdmin({ id: chatId })) return;
  await confirmAdminCanStart(chatId);
}

export async function setRequisitesForAdmin(value) {
  return updatePaymentSettings(value);
}

export async function orderFileUpload(orderId, userId, bytes, mime, filename) {
  return attachReceiptFromApp(orderId, userId, bytes, mime, filename);
}

export async function uploadProductPhoto(user, bytes, mime, filename) {
  requireAdmin(user);
  if (!validMediaBytes(bytes, mime, 'image')) fail('invalid_image');
  return createProductPhoto(bytes, mime, user.id, filename);
}

export async function getPrivateOrderReceipt(orderId) {
  return orderById(orderId);
}

export async function allAdmins() { return [...ADMIN_IDS]; }

export async function getProductInternal(productId) { return productById(productId); }

export async function ensureAdmin(user) { requireAdmin(user); }

export async function getOrderForUser(orderId, userId) { return orderById(orderId, userId); }

export async function statusError(code) { fail(code); }
