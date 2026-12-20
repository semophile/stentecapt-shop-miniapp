import React, { useRef, useState } from 'react';
import { api, money, orderDate, orderLabel } from './api';
import { EmptyState, ErrorNotice, Icon, Sheet } from './components';
import { haptic, initData, openTelegram } from './telegram';

function DeliveryForm({ product, settings, onCreated }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const key = useRef(globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const fee = settings.delivery_fee ?? 400;
  async function submit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const data = new FormData(form);
    const fields = Object.fromEntries(data);
    const phone = String(fields.phone).replace(/[^\d+]/g, '');
    if (phone.replace(/\D/g, '').length < 10 || phone.replace(/\D/g, '').length > 15) { setError('Проверьте номер телефона.'); haptic('error'); return; }
    if (String(fields.full_name).trim().split(/\s+/).length < 2) { setError('Укажите фамилию и имя получателя.'); haptic('error'); return; }
    setBusy(true); setError('');
    try {
      const order = await api('/api/orders', { method: 'POST', body: { product_id: product.id, full_name: fields.full_name.trim(), phone, city: fields.city.trim(), ozon_address: fields.ozon_address.trim(), email: fields.email?.trim() || '', request_key: key.current } });
      haptic('success'); onCreated(order);
    } catch (err) { setError(err.message); haptic('error'); } finally { setBusy(false); }
  }
  return <form className="checkout-form" onSubmit={submit}>
    <div className="sheet-scroll checkout-scroll"><div className="checkout-summary"><h3>{product.title}</h3><p><span>Стоимость вещи</span><span>{money(product.price)}</span></p><p><span>Доставка Ozon</span><span>{money(fee)}</span></p><p className="summary-total"><span>Итого</span><strong>{money(product.price + fee)}</strong></p></div>
      <h3 className="form-heading">Данные получателя</h3><label className="field">Фамилия, имя и отчество<input name="full_name" autoComplete="name" placeholder="Иванов Иван Иванович" required minLength={5} maxLength={120}/></label><label className="field">Телефон<input name="phone" type="tel" inputMode="tel" autoComplete="tel" placeholder="+7 999 123-45-67" required minLength={10} maxLength={32}/></label><label className="field">Город<input name="city" autoComplete="address-level2" placeholder="Москва" required minLength={2} maxLength={80}/></label><label className="field">Адрес пункта выдачи Ozon<textarea name="ozon_address" autoComplete="off" placeholder="Улица, дом, адрес ПВЗ" rows={2} required minLength={5} maxLength={160}/></label><label className="field">Email <span className="optional">необязательно</span><input name="email" type="email" inputMode="email" autoComplete="email" placeholder="mail@example.ru" maxLength={100}/></label><p className="field-note">Если в вашем городе нет пункта выдачи Ozon, <button type="button" className="inline-link" onClick={() => openTelegram(settings.owner_username)}>напишите владельцу</button>.</p><label className="consent"><input type="checkbox" name="consent" required/><span>Согласен на передачу указанных данных продавцу для оформления и доставки заказа.</span></label>{error ? <ErrorNotice>{error}</ErrorNotice> : null}
    </div><footer className="sheet-footer"><button className="button primary" disabled={busy || !settings.payment_configured} type="submit">{busy ? 'Создаём заявку…' : 'Перейти к оплате'}{!busy ? <Icon name="arrow" size={19}/> : null}</button>{!settings.payment_configured ? <p className="footer-hint">Реквизиты пока не настроены.</p> : <p className="footer-hint">Реквизиты появятся на следующем шаге.</p>}</footer>
  </form>;
}

function Payment({ order: initialOrder, settings, onOrderChanged }) {
  const [order, setOrder] = useState(initialOrder);
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const input = useRef(null);
  const isWaiting = order.status === 'awaiting_receipt';
  const isReview = order.status === 'pending_payment';
  function changed(next) { setOrder(next); onOrderChanged?.(next); }
  async function copy() {
    const card = order.payment?.card || '';
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(card.replace(/\s/g, ''));
      else { const el = document.createElement('textarea'); el.value = card.replace(/\s/g, ''); el.style.position = 'fixed'; el.style.opacity = '0'; document.body.append(el); el.select(); const ok = document.execCommand('copy'); el.remove(); if (!ok) throw new Error(); }
      haptic('success'); setCopied(true); setTimeout(() => setCopied(false), 1800);
    } catch { setError('Не удалось скопировать. Выделите номер карты вручную.'); }
  }
  async function upload(event) {
    event.preventDefault();
    if (!file) { setError('Прикрепите фото или PDF чека.'); return; }
    if (file.size > 10 * 1024 * 1024) { setError('Максимальный размер файла — 10 МБ.'); return; }
    const data = new FormData(); data.append('file', file);
    setBusy(true); setError('');
    try { changed(await api(`/api/orders/${order.id}/receipt`, { method: 'POST', body: data })); haptic('success'); setFile(null); } catch (err) { setError(err.message); haptic('error'); } finally { setBusy(false); }
  }
  async function cancel() {
    setBusy(true); setError('');
    try { changed(await api(`/api/orders/${order.id}/cancel`, { method: 'POST' })); haptic('success'); } catch (err) { setError(err.message); } finally { setBusy(false); setConfirmCancel(false); }
  }
  const expiry = order.expires_at ? orderDate(order.expires_at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '';
  return <form className="payment-form" onSubmit={upload}><div className="sheet-scroll checkout-scroll">
    <div className={`payment-state ${isWaiting ? '' : 'complete'}`}><div className="state-icon"><Icon name={isWaiting ? 'receipt' : 'check'} size={27}/></div><h3>{isWaiting ? 'Оплата заказа' : orderLabel(order.status)}</h3><p>Заказ №{String(order.id).slice(-8)}</p></div>
    <div className="checkout-summary"><h3>{order.product_title}</h3><p><span>Стоимость вещи</span><span>{money(order.product_price)}</span></p><p><span>Доставка Ozon</span><span>{money(order.delivery_fee)}</span></p><p className="summary-total"><span>Итого к переводу</span><strong>{money(order.total)}</strong></p></div>
    {isWaiting ? <><section className="payment-details"><h3>Реквизиты для оплаты</h3><p className="bank-name">{order.payment?.bank}</p><div className="card-number-row"><span className="card-number">{order.payment?.card}</span><button type="button" className="icon-button" onClick={copy} aria-label="Скопировать номер карты"><Icon name={copied ? 'check' : 'copy'}/></button></div><p className="recipient">Получатель: {order.payment?.recipient}</p><span className="copy-status" aria-live="polite">{copied ? 'Номер скопирован' : '\u00a0'}</span></section><p className="payment-instruction">После перевода прикрепите фото или PDF чека. Продавец проверит оплату.</p>{expiry ? <p className="field-note">Бронь до {expiry}.</p> : null}<input ref={input} className="visually-hidden" type="file" accept="image/jpeg,image/png,application/pdf" onChange={event => { setFile(event.target.files?.[0] || null); setError(''); }}/><button className={`upload-receipt ${file ? 'has-file' : ''}`} type="button" onClick={() => { haptic(); input.current?.click(); }}><Icon name={file ? 'check' : 'upload'} size={25}/><span>{file ? file.name : 'Прикрепить чек'}</span><small>JPG, PNG или PDF · до 10 МБ</small></button></> : <div className="order-message"><p>{isReview ? 'Чек отправлен продавцу. Подтверждение придёт в Telegram.' : order.status === 'paid' ? 'Продавец подтвердил оплату. Подробности доставки придут в Telegram.' : 'Подробности можно уточнить у владельца.'}</p><button className="text-button" type="button" onClick={() => openTelegram(settings.owner_username)}>Написать владельцу <Icon name="arrow" size={17}/></button></div>}
    {order.full_name ? <section className="delivery-recap"><h3>Доставка</h3><p>{order.full_name}</p><p>{order.phone}</p><p>{order.city}, {order.ozon_address}</p></section> : null}{error ? <ErrorNotice>{error}</ErrorNotice> : null}
    {isWaiting ? <div className="cancel-order">{confirmCancel ? <><p>Отменить заявку и снять бронь?</p><div><button className="text-button danger" type="button" disabled={busy} onClick={cancel}>Да, отменить</button><button className="text-button" type="button" onClick={() => setConfirmCancel(false)}>Оставить</button></div></> : <button type="button" className="text-button muted" onClick={() => setConfirmCancel(true)}>Отменить заказ</button>}</div> : null}
    </div>{isWaiting ? <footer className="sheet-footer"><button className="button primary" type="submit" disabled={busy || !file}>{busy ? 'Отправляем…' : 'Я оплатил · отправить чек'}<Icon name="check" size={19}/></button><p className="footer-hint">Оплату подтверждает продавец.</p></footer> : null}</form>;
}

export default function Checkout({ product, order: existingOrder, settings, onClose, onOrderChanged }) {
  const [order, setOrder] = useState(existingOrder || null);
  function created(next) { setOrder(next); onOrderChanged?.(next); }
  return <Sheet title={order ? 'Заказ' : 'Оформление заявки'} onClose={onClose} className="checkout-sheet">{!initData() ? <div className="sheet-scroll"><EmptyState icon="receipt" title="Оформление в Telegram"><button className="button primary" onClick={() => openTelegram(settings.bot_username || settings.owner_username)}>Открыть Telegram <Icon name="arrow" size={18}/></button></EmptyState></div> : order ? <Payment order={order} settings={settings} onOrderChanged={onOrderChanged}/> : <DeliveryForm product={product} settings={settings} onCreated={created}/>}</Sheet>;
}
