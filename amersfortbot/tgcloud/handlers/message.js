import { api, db } from 'sdk';
import { and, desc, eq, gt } from 'sdk/db';
import { orders } from '../schema.js';
import {
  APP_URL,
  BOT_USERNAME,
  OWNER_USERNAME,
  escapeHtml,
  isAdmin,
  productAppUrl,
} from '../lib/rules.js';
import {
  adminMenu,
  attachReceiptFromBot,
  importAdminMessage,
  listRecentProducts,
  paymentStatus,
  setRequisitesForAdmin,
} from '../lib/shop.js';

function menuMarkup(url = APP_URL) {
  return { inline_keyboard: [[{ text: 'Открыть каталог', web_app: { url } }]] };
}

function helpText() {
  return '<b>Управление магазином</b>\n\nПришлите фото, альбом или пост — напрямую, пересылкой из канала или из «Избранного». Обычный текст тоже создаёт черновик.\n\n'
    + '<code>/items</code> — последние карточки\n'
    + '<code>/payment</code> — проверить реквизиты\n'
    + '<code>/requisites Банк | Номер карты | Получатель</code> — настроить оплату\n\n'
    + 'Карточки, категории и скидка редактируются в мини-приложении. Импорт создаёт черновик; добавьте фото, укажите цену и опубликуйте его.';
}

async function welcome(message, payload = '') {
  const chatId = Number(message.chat.id);
  const user = message.from;
  try {
    await api.setChatMenuButton({
      chat_id: chatId,
      menu_button: { type: 'web_app', text: 'Каталог', web_app: { url: APP_URL } },
    });
  } catch (error) {
    console.warn('MENU_BUTTON_FAILED', { code: error?.code || 'BOT_API' });
  }
  if (isAdmin(user)) await adminMenu(chatId);

  if (payload === 'import' && isAdmin(user)) {
    await api.sendMessage({
      chat_id: chatId,
      text: '<b>Добавление товара</b>\n\nПришлите сюда фото, альбом, пост из канала или текст. Можно отправить публикацию напрямую или переслать её из «Избранного». В админке появится черновик для редактирования.',
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [[{ text: 'Открыть управление', web_app: { url: `${APP_URL}?admin=1` } }]] },
    });
    return;
  }
  const productStart = /^product_(\d+)$/u.exec(payload);
  const url = productStart ? productAppUrl(Number(productStart[1])) : APP_URL;
  await api.sendMessage({
    chat_id: chatId,
    text: '<b>амерсфорт</b>\nКаталог одежды и оформление заказов — в приложении.',
    parse_mode: 'HTML',
    reply_markup: menuMarkup(url),
  });
}

async function adminCommand(message, command, rest) {
  const chatId = Number(message.chat.id);
  if (command === '/help') {
    await api.sendMessage({ chat_id: chatId, text: helpText(), parse_mode: 'HTML', reply_markup: menuMarkup(`${APP_URL}?admin=1`) });
    return true;
  }
  if (command === '/items') {
    const rows = await listRecentProducts();
    const text = rows.length
      ? '<b>Последние карточки</b>\n\n' + rows.slice(0, 25).map((row) => `#${row.id} · ${escapeHtml(row.title.slice(0, 70))} · ${row.price ?? 'цена?'} ₽ · ${escapeHtml(row.status)}`).join('\n')
      : 'Карточек пока нет. Пришлите фото, альбом, пост или текст.';
    await api.sendMessage({ chat_id: chatId, text, parse_mode: 'HTML', reply_markup: menuMarkup(`${APP_URL}?admin=1`) });
    return true;
  }
  if (command === '/payment') {
    const payment = await paymentStatus();
    const text = payment.configured
      ? `<b>Реквизиты настроены</b>\n${escapeHtml(payment.bank)}\nКарта: •••• ${escapeHtml(payment.card_last4)}\n${escapeHtml(payment.recipient)}`
      : 'Реквизиты не настроены. Используйте /requisites Банк | Номер карты | Получатель.';
    await api.sendMessage({ chat_id: chatId, text, parse_mode: 'HTML' });
    return true;
  }
  if (command === '/requisites') {
    try {
      await setRequisitesForAdmin(rest);
      await api.sendMessage({ chat_id: chatId, text: 'Реквизиты сохранены. Новые заявки будут использовать их.' });
    } catch {
      await api.sendMessage({ chat_id: chatId, text: 'Формат: /requisites Банк | Номер карты | Получатель' });
    }
    return true;
  }
  return false;
}

async function handleBuyerReceipt(message) {
  const userId = Number(message.from.id);
  const file = message.document;
  const photos = message.photo || [];
  const photo = photos.at(-1);
  const mime = photo ? 'image/jpeg' : file?.mime_type;
  const fileId = photo?.file_id || file?.file_id;
  if (!fileId || !['image/jpeg', 'image/png', 'application/pdf'].includes(mime)) return false;
  const time = Math.floor(Date.now() / 1000);
  const rows = await db.select().from(orders).where(and(
    eq(orders.userId, userId),
    eq(orders.status, 'awaiting_receipt'),
    gt(orders.expiresAt, time),
  )).orderBy(desc(orders.createdAt)).limit(4).all();
  if (rows.length !== 1) {
    const text = rows.length > 1
      ? 'Не получилось определить заказ для чека. Прикрепите чек в нужной заявке в мини-приложении.'
      : `Сейчас нет активной заявки для чека. Откройте каталог: @${BOT_USERNAME}`;
    await api.sendMessage({ chat_id: userId, text, reply_markup: menuMarkup() });
    return true;
  }
  await attachReceiptFromBot(rows[0], fileId, mime, photo ? 'photo' : 'document');
  return true;
}

export default async function (message) {
  if (!message?.chat || !message.from) return;
  const chatId = Number(message.chat.id);
  const user = message.from;
  const privateChat = message.chat.type === 'private' && chatId === Number(user.id);
  const text = String(message.text || '');
  const commandMatch = /^\/(\w+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/u.exec(text.trim());
  const command = commandMatch ? `/${commandMatch[1].toLowerCase()}` : '';
  const rest = commandMatch?.[2] || '';

  if (command === '/start') {
    if (privateChat) await welcome(message, rest.trim().split(/\s+/u)[0] || '');
    return;
  }
  if (command === '/help') {
    if (isAdmin(user)) await adminCommand(message, command, rest);
    else await api.sendMessage({ chat_id: chatId, text: '<b>амерсфорт</b>\nОткройте каталог и заказы в приложении.', parse_mode: 'HTML', reply_markup: menuMarkup() });
    return;
  }

  if (privateChat && isAdmin(user) && command) {
    if (await adminCommand(message, command, rest)) return;
  }

  if (privateChat && !isAdmin(user) && (message.photo?.length || message.document)) {
    if (await handleBuyerReceipt(message)) return;
  }

  if (isAdmin(user) && (text || message.caption || message.photo?.length || message.document)) {
    try {
      await importAdminMessage(message, user);
    } catch (error) {
      console.warn('IMPORT_FAILED', { code: error?.code || 'IMPORT', type: error?.constructor?.name || 'Error' });
      if (privateChat) await api.sendMessage({ chat_id: chatId, text: 'Не удалось добавить пост. Проверьте формат фото и попробуйте отправить его ещё раз.' }).catch(() => {});
    }
    return;
  }

  if (privateChat) {
    await api.sendMessage({ chat_id: chatId, text: '<b>амерсфорт</b>', parse_mode: 'HTML', reply_markup: menuMarkup() });
  }
}
