import { initData } from './telegram';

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
};

export async function api(path, { method = 'GET', body, signal } = {}) {
  const form = body instanceof FormData;
  const headers = { 'X-Telegram-Init-Data': initData() };
  if (body && !form) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, {
    method, headers, signal, credentials: 'same-origin',
    body: body ? (form ? body : JSON.stringify(body)) : undefined,
  });
  let data;
  try { data = await response.json(); } catch { data = null; }
  if (!response.ok) {
    const code = typeof data?.detail === 'string' ? data.detail : data?.error;
    const message = messages[code] || (response.status === 401 ? messages.unauthorized : response.status === 403 ? 'Доступ ограничен.' : response.status === 409 ? 'Статус вещи изменился. Обновите каталог.' : response.status === 413 ? messages.receipt_too_large : response.status === 422 ? 'Проверьте заполненные поля.' : 'Не удалось выполнить запрос. Попробуйте ещё раз.');
    const error = new Error(message);
    error.status = response.status;
    error.code = code;
    throw error;
  }
  return data;
}

export const money = value => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(Number(value)) + ' ₽';
export const orderDate = value => new Date(typeof value === 'number' ? value * 1000 : value);
export const orderLabel = status => ({ awaiting_receipt: 'Ожидает чека', pending_payment: 'Проверяем оплату', paid: 'Оплата подтверждена', rejected: 'Оплата отклонена', cancelled: 'Отменён', expired: 'Бронь истекла' }[status] || 'Обрабатывается');

export const previewProducts = [
  { id: 'demo-white', title: 'striped white · blue longsleeve', description: 'Демонстрационная карточка.', category: 'Зипки, худи, свитшоты, лонгсливы', size: 'S–M', measurements: 'Демонстрационные данные', price: 2000, images: ['/demo/striped-white.png'], demoPhoto: 'white', status: 'available' },
  { id: 'demo-dark', title: 'stripped emo longsleeve', description: 'Демонстрационная карточка.', category: 'Зипки, худи, свитшоты, лонгсливы', size: 'M', measurements: 'Демонстрационные данные', price: 2000, images: ['/demo/striped-dark.png'], demoPhoto: 'dark', status: 'available' },
];
