const messages = {
  product_unavailable: 'Эта вещь уже недоступна. Обновите каталог.',
  product_reserved: 'Эта вещь сейчас забронирована.',
  payment_not_configured: 'Реквизиты пока не настроены. Напишите владельцу.',
  invalid_receipt: 'Прикрепите фото или PDF чека.',
  invalid_receipt_format: 'Прикрепите чек в формате JPG, PNG или PDF.',
  receipt_too_large: 'Файл слишком большой. Максимум 10 МБ.',
  order_expired: 'Время брони истекло. Оформите заказ заново.',
  invalid_init_data: 'Откройте приложение заново через Telegram.',
  unauthorized: 'Откройте приложение через Telegram.',
  active_order_exists: 'У вас уже есть заявка на эту вещь. Откройте «Заказы».',
  too_many_active_orders: 'У вас уже есть три активные заявки. Завершите или отмените их в разделе «Заказы».',
  rate_limited: 'Слишком много запросов. Подождите немного и повторите.',
  order_not_awaiting_receipt: 'Заявка уже обработана или время брони истекло. Обновите раздел «Заказы».',
  product_has_active_order: 'По этой вещи есть заказ. Дождитесь завершения его обработки.',
  price_and_photo_required: 'Для публикации укажите цену и добавьте фото.',
  category_exists: 'Категория с таким названием уже существует.',
  invalid_category_name: 'Введите название категории до 100 символов.',
  category_in_use: 'Выберите категорию для переноса товаров.',
  category_not_found: 'Категория уже удалена. Обновите список.',
  invalid_category_target: 'Выберите другую категорию для переноса.',
  category_target_not_found: 'Категория для переноса не найдена. Обновите список.',
  invalid_images: 'Можно сохранить до 12 фотографий.',
  invalid_image_url: 'Загрузите фотографию заново.',
  image_not_found: 'Фото не найдено. Загрузите его заново.',
  invalid_image: 'Выберите фотографию в формате JPG, PNG или WebP.',
  invalid_price: 'Укажите корректную цену.',
  invalid_discount: 'Введите целый процент скидки от 0 до 100.',
  start_bot_first: 'Сначала откройте бота и нажмите «Старт», затем повторите загрузку фото.',
  upload_not_found: 'Загрузка истекла. Выберите файл ещё раз.',
};

const mediaCache = new Map();
const CHUNK_SIZE = 240 * 1024;

function telegram() { return window.Telegram?.WebApp; }

function endpoint(name, input, signal) {
  const serverless = telegram()?.Serverless;
  if (!serverless?.call) return Promise.reject(new Error('Откройте приложение из Telegram.'));
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    let settled = false;
    const abort = () => {
      if (settled) return;
      settled = true;
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', abort, { once: true });
    serverless.call(name, input, (error, result) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      if (error) {
        const code = error.parameters?.code || error.code || (error.type === 'UNAUTHORIZED' ? 'unauthorized' : '');
        const failure = new Error(messages[code] || error.message || 'Не удалось выполнить запрос. Попробуйте ещё раз.');
        failure.code = code;
        failure.status = Number(error.parameters?.status) || (error.type === 'UNAUTHORIZED' ? 401 : 400);
        reject(failure);
        return;
      }
      resolve(result);
    });
  });
}

function encodeBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
  }
  return btoa(binary);
}

async function uploadFile(path, file, signal) {
  const receiptMatch = /^\/api\/orders\/(\d+)\/receipt$/u.exec(path);
  const purpose = receiptMatch ? 'receipt' : 'image';
  const targetId = receiptMatch ? Number(receiptMatch[1]) : undefined;
  if (!file || file.size < 1 || file.size > 10 * 1024 * 1024) {
    const error = new Error(messages.receipt_too_large);
    error.code = 'receipt_too_large';
    throw error;
  }
  const totalParts = Math.ceil(file.size / CHUNK_SIZE);
  const started = await endpoint('api', {
    method: 'POST', path: '/api/uploads/start',
    body: { purpose, target_id: targetId, size: file.size, mime: file.type, filename: file.name, total_parts: totalParts },
  }, signal);
  for (let partIndex = 0; partIndex < totalParts; partIndex += 1) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const chunk = await file.slice(partIndex * CHUNK_SIZE, Math.min((partIndex + 1) * CHUNK_SIZE, file.size)).arrayBuffer();
    await endpoint('api', {
      method: 'POST', path: '/api/uploads/part',
      body: { upload_id: started.upload_id, part_index: partIndex, data: encodeBase64(chunk) },
    }, signal);
  }
  return endpoint('api', { method: 'POST', path: '/api/uploads/finish', body: { upload_id: started.upload_id } }, signal);
}

export async function api(path, { method = 'GET', body, signal } = {}) {
  if (body instanceof FormData) {
    const file = body.get('file');
    if (!(file instanceof File)) throw new Error('Выберите файл ещё раз.');
    return uploadFile(path, file, signal);
  }
  return endpoint('api', { method, path, body: body || {} }, signal);
}

export async function resolveMedia(source) {
  if (typeof source !== 'string' || !source.startsWith('tgmedia:')) return source;
  if (mediaCache.has(source)) return mediaCache.get(source);
  const match = /^tgmedia:(\d+)(\?thumb=1)?$/u.exec(source);
  if (!match) return '';
  const task = endpoint('api', { method: 'GET', path: `/api/media/${match[1]}${match[2] || ''}` })
    .then((result) => result.data)
    .catch(() => '');
  mediaCache.set(source, task);
  if (mediaCache.size > 120) mediaCache.delete(mediaCache.keys().next().value);
  return task;
}

export const money = (value) => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(Number(value)) + ' ₽';
export const orderDate = (value) => new Date(typeof value === 'number' ? value * 1000 : value);
export const orderLabel = (status) => ({
  awaiting_receipt: 'Ожидает чека', pending_payment: 'Проверяем оплату', paid: 'Оплата подтверждена',
  rejected: 'Оплата отклонена', cancelled: 'Отменён', expired: 'Бронь истекла',
}[status] || 'Обрабатывается');

export const previewProducts = [
  { id: 'demo-white', title: 'striped white · blue longsleeve', description: 'Демонстрационная карточка.', category: 'Зипки, худи, свитшоты, лонгсливы', size: 'S–M', measurements: 'Демонстрационные данные', price: 2000, images: ['/demo/striped-white.png'], demoPhoto: 'white', status: 'available' },
  { id: 'demo-dark', title: 'stripped emo longsleeve', description: 'Демонстрационная карточка.', category: 'Зипки, худи, свитшоты, лонгсливы', size: 'M', measurements: 'Демонстрационные данные', price: 2000, images: ['/demo/striped-dark.png'], demoPhoto: 'dark', status: 'available' },
];
