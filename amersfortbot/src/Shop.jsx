import React, { useEffect, useId, useRef, useState } from 'react';
import { api, money, orderDate, orderLabel } from './api';
import { EmptyState, ErrorNotice, Icon, ImageFrame, ProductPrice, Sheet } from './components';
import { haptic, initData, openTelegram } from './telegram';

export function CategorySelect({ categories, value, onChange }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const trigger = useRef(null);
  const list = useRef(null);
  const id = useId();
  const options = ['Все товары', ...categories.filter(c => c !== 'Все товары')];
  useEffect(() => {
    if (!open) return;
    const outside = event => { if (!root.current?.contains(event.target)) setOpen(false); };
    document.addEventListener('pointerdown', outside);
    const selected = list.current?.querySelector('[aria-selected="true"]');
    selected?.focus();
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  function select(option) { haptic('selection'); onChange(option === 'Все товары' ? '' : option); setOpen(false); trigger.current?.focus(); }
  function onKey(event) {
    if (event.key === 'Escape') { setOpen(false); trigger.current?.focus(); return; }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const nodes = [...list.current.querySelectorAll('[role="option"]')];
    const index = nodes.indexOf(document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? nodes.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + nodes.length) % nodes.length;
    nodes[next]?.focus();
  }
  return <div className={`category-select ${open ? 'is-open' : ''}`} ref={root}>
    <span className="field-kicker" id={`${id}-label`}>Категория</span>
    <button ref={trigger} className="category-trigger" aria-labelledby={`${id}-label ${id}-value`} aria-expanded={open} aria-haspopup="listbox" aria-controls={`${id}-options`} onClick={() => { haptic(); setOpen(v => !v); }} onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true); } }}><span id={`${id}-value`}>{value || 'Все товары'}</span><Icon name="chevron" size={19}/></button>
    {open ? <div ref={list} className="category-options" role="listbox" aria-labelledby={`${id}-label`} id={`${id}-options`} onKeyDown={onKey}>{options.map(option => <button key={option} type="button" role="option" tabIndex={-1} aria-selected={(value || 'Все товары') === option} onClick={() => select(option)}><span>{option}</span>{(value || 'Все товары') === option ? <Icon name="check" size={18}/> : null}</button>)}</div> : null}
  </div>;
}

export const sorts = [ ['new', 'Сначала новые'], ['price-asc', 'Сначала дешевле'], ['price-desc', 'Сначала дороже'], ['title', 'По названию'] ];

export function SortSheet({ value, onChange, onClose }) {
  return <Sheet title="Сортировка" onClose={onClose} className="small-sheet"><div className="option-list" role="radiogroup" aria-label="Сортировка">{sorts.map(([key, title]) => <button key={key} role="radio" aria-checked={value === key} onClick={() => { haptic('selection'); onChange(key); onClose(); }}><span>{title}</span>{value === key ? <Icon name="check"/> : null}</button>)}</div></Sheet>;
}

export function ProductCard({ product, favorite, onFavorite, onOpen, index }) {
  return <article className="product-card" style={{ '--index': Math.min(index, 6) }}>
    <div className="product-visual"><button className="product-photo-button" onClick={() => { haptic(); onOpen(product); }} aria-label={`Открыть ${product.title}`}><ImageFrame product={product} src={product.thumbnails?.[0] || product.images?.[0]} eager={index < 4}/></button><button className={`favorite-button ${favorite ? 'is-active' : ''}`} onClick={() => onFavorite(product.id)} aria-label={favorite ? `Убрать ${product.title} из избранного` : `В избранное: ${product.title}`} aria-pressed={favorite}><Icon name="heart" size={21} filled={favorite}/></button></div>
    <button className="product-title" onClick={() => { haptic(); onOpen(product); }}>{product.title}</button>
    <div className="product-meta">{product.size ? <span>{product.size}</span> : null}<ProductPrice product={product}/></div>
  </article>;
}

export function ProductDetail({ product, settings, preview, favorite, onFavorite, onBuy, onClose }) {
  const gallery = useRef(null);
  const [current, setCurrent] = useState(0);
  const images = product.images?.length ? product.images : [null];
  return <Sheet title="О вещи" onClose={onClose} className="product-sheet" headerAction={<button className={`icon-button ${favorite ? 'accent' : ''}`} aria-pressed={favorite} aria-label={favorite ? 'Убрать из избранного' : 'В избранное'} onClick={() => onFavorite(product.id)}><Icon name="heart" filled={favorite}/></button>}>
    <div className="sheet-scroll">
      <div ref={gallery} className="product-gallery" aria-label="Фотографии вещи" onScroll={event => { const el = event.currentTarget; const next = Math.round(el.scrollLeft / el.clientWidth); if (next !== current) setCurrent(next); }}>{images.map((src, index) => <div className="gallery-slide" key={`${src}-${index}`}><ImageFrame product={product} src={src} eager={index === 0} natural/></div>)}</div>
      {images.length > 1 ? <div className="gallery-dots" aria-label="Выбрать фотографию">{images.map((_, index) => <button key={index} className={index === current ? 'is-active' : ''} aria-label={`Фото ${index + 1} из ${images.length}`} aria-current={index === current ? 'true' : undefined} onClick={() => { haptic('selection'); gallery.current?.scrollTo({ left: index * gallery.current.clientWidth, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); }}><span/></button>)}</div> : null}
      <div className="product-information"><div className="detail-title-row"><h3>{product.title}</h3><ProductPrice product={product}/></div><div className="detail-properties">{product.size ? <p><span>Размер</span><b>{product.size}</b></p> : null}{product.category ? <p><span>Категория</span><b>{product.category}</b></p> : null}</div>{product.measurements ? <section className="detail-section"><h4>Замеры</h4><p>{product.measurements}</p></section> : null}{product.description ? <section className="detail-section"><h4>Описание</h4><p>{product.description}</p></section> : null}<button className="text-button owner-link" onClick={() => openTelegram(settings.owner_username)}>Написать владельцу <Icon name="arrow" size={17}/></button></div>
    </div>
    <footer className="sheet-footer"><button className="button primary" onClick={() => { haptic('medium'); onBuy(product); }} disabled={preview || product.status !== 'available'}>{preview ? 'Демо · оформление отключено' : product.status !== 'available' ? (product.status === 'sold' ? 'Продано' : 'Забронировано') : 'Купить'}{!preview && product.status === 'available' ? <Icon name="arrow" size={20}/> : null}</button>{!preview ? <p className="footer-hint">Доставка Ozon · {money(settings.delivery_fee ?? 400)}</p> : null}</footer>
  </Sheet>;
}

export function Orders({ settings, preview, onOpenOrder }) {
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const authenticated = Boolean(initData());
  async function load() {
    setLoading(true); setError('');
    try { const result = await api('/api/orders'); setOrders(result.orders || []); } catch (err) { setError(err.message); } finally { setLoading(false); }
  }
  useEffect(() => { if (authenticated && !preview) load(); }, [authenticated, preview]);
  if (!authenticated || preview) return <EmptyState icon="receipt" title="Заказы">{preview ? <p>В демо оформление отключено.</p> : <><p>Откройте приложение в Telegram.</p><button className="button secondary" onClick={() => openTelegram(settings.bot_username || settings.owner_username)}>Открыть Telegram <Icon name="arrow" size={18}/></button></>}</EmptyState>;
  if (loading) return <div className="loading-list" aria-label="Загрузка заказов"><div className="skeleton order-skeleton"/><div className="skeleton order-skeleton"/></div>;
  if (error) return <ErrorNotice onRetry={load}>{error}</ErrorNotice>;
  if (!orders.length) return <EmptyState icon="receipt" title="Заказов пока нет"/>;
  return <div className="orders-list">{orders.map(order => <button className="order-row" key={order.id} onClick={() => { haptic(); onOpenOrder(order); }}><div className="order-row-top"><span>Заказ №{String(order.id).slice(-8)}</span><span className={`order-status status-${order.status}`}>{orderLabel(order.status)}</span></div><h3>{order.product_title}</h3><div className="order-row-bottom"><span>{orderDate(order.created_at).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })}</span><strong>{money(order.total)}</strong><Icon name="arrow" size={19}/></div></button>)}</div>;
}
