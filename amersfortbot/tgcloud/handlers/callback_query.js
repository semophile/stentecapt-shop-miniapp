import { api } from 'sdk';
import { decideOrder } from '../lib/shop.js';
import { isAdmin } from '../lib/rules.js';

export default async function (query) {
  const user = query?.from;
  const message = query?.message;
  const privateChat = message?.chat?.type === 'private' && Number(message.chat.id) === Number(user?.id);
  if (!isAdmin(user) || !privateChat) {
    await api.answerCallbackQuery({ callback_query_id: query.id, text: 'Нет доступа', show_alert: true });
    return;
  }
  const match = /^order:(paid|rejected):(\d+)$/u.exec(query.data || '');
  if (!match) {
    await api.answerCallbackQuery({ callback_query_id: query.id, text: 'Действие недоступно', show_alert: true });
    return;
  }
  try {
    await decideOrder(Number(match[2]), match[1], user, true);
    await api.answerCallbackQuery({
      callback_query_id: query.id,
      text: match[1] === 'paid' ? 'Оплата подтверждена' : 'Заявка отклонена',
      show_alert: true,
    });
  } catch (error) {
    await api.answerCallbackQuery({
      callback_query_id: query.id,
      text: error?.code === 'order_not_awaiting_receipt' ? 'Заявка уже обработана' : 'Заявка не найдена',
      show_alert: true,
    });
  }
}
