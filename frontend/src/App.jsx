import React, { lazy, Suspense, useDeferredValue, useEffect, useRef, useState } from 'react';
import { api, previewProducts } from './api';
import { EmptyState, ErrorNotice, Icon, Logo, Sheet, Splash } from './components';
import { CategorySelect, Orders, ProductCard, ProductDetail, SortSheet } from './Shop';
import { haptic, initData, openTelegram, setupTelegram, telegram } from './telegram';
import { productLaunch } from './product-links';

const Checkout = lazy(() => import('./Checkout'));
const Admin = lazy(() => import('./Admin'));
const urlParams = new URLSearchParams(window.location.search);
const preview = urlParams.get('preview') === '1';
const requestedAdmin = urlParams.get('admin') === '1';
const requestedProductId = /^\d+$/.test(urlParams.get('product') || '') ? Number(urlParams.get('product')) : null;
const requestedOrderId = /^\d{1,12}$/.test(urlParams.get('order') || '') ? Number(urlParams.get('order')) : null;
const fallbackSettings = { owner_username: 'amersfortcreator', bot_username: '', delivery_fee: 400, payment_configured: false };
const defaultCategories = ['Верхняя одежда', 'Зипки, худи, свитшоты, лонгсливы', 'Свитеры, джемперы, кардиганы', 'Футболки', 'Рубашки', 'Брюки, джинсы', 'Аксессуары'];

function readFavorites() {
  try { const data = JSON.parse(localStorage.getItem('stentecapt-favorites-v1') || '[]'); return Array.isArray(data) ? data.filter(id => typeof id === 'string').slice(0, 1000) : []; } catch { return []; }
}

export default function App() {
  const [tab, setTab] = useState('catalog');
  const [catalog, setCatalog] = useState({ products: preview ? previewProducts : [], categories: defaultCategories, settings: fallbackSettings });
  const [loading, setLoading] = useState(!preview);
  const [error, setError] = useState('');
  const [admin, setAdmin] = useState(false);
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [category, setCategory] = useState('');
  const [sort, setSort] = useState('new');
  const [favorites, setFavorites] = useState(readFavorites);
  const [modal, setModal] = useState(null);
  const [ordersRevision, setOrdersRevision] = useState(0);
  const lastLaunch = useRef('');
  const linkRequest = useRef(null);
  const activeModal = useRef(modal);
  activeModal.current = modal;
  const catalogSequence = useRef(0);
  const catalogRequests = useRef(0);
  const lastCatalogSync = useRef(0);
  function productUrl(id) {
    const url = new URL(window.location.href);
    for (const key of ['tgWebAppStartParam', 'startapp', 'product']) url.searchParams.delete(key);
    if (id) url.searchParams.set('product', String(id));
    window.history.replaceState(null, '', url);
  }
  function closeProduct() { linkRequest.current?.abort(); setModal(null); productUrl(null); }
  function openProduct(product) { productUrl(product.id); setModal({ type: 'product', product }); }
  async function loadCatalog({ background = false } = {}) {
    if (preview) return;
    if (background && (catalogRequests.current || Date.now() - lastCatalogSync.current < 4000)) return;
    const sequence = ++catalogSequence.current;
    catalogRequests.current += 1;
    if (!background) { setLoading(true); setError(''); }
    try {
      const data = await api('/api/catalog');
      if (sequence === catalogSequence.current) {
        setCatalog({ products: data.products || [], categories: data.categories || defaultCategories, settings: { ...fallbackSettings, ...data.settings } });
        lastCatalogSync.current = Date.now(); setError('');
      }
    } catch (err) { if (!background && sequence === catalogSequence.current) setError(err.message); }
    finally { catalogRequests.current -= 1; if (sequence === catalogSequence.current) setLoading(false); }
  }
  useEffect(() => {
    if (preview) return;
    const app = telegram();
    const refresh = () => { if (document.visibilityState !== 'hidden') loadCatalog({ background: true }); };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    try { app?.onEvent?.('activated', refresh); } catch { /* Older client. */ }
    const timer = setInterval(refresh, 30000);
    return () => { clearInterval(timer); window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh); try { app?.offEvent?.('activated', refresh); } catch { /* Older client. */ } };
  }, []);
  useEffect(() => {
    setupTelegram();
    loadCatalog();
    if (initData() && !preview) api('/api/me').then(result => {
      const verifiedAdmin = result.is_admin === true;
      setAdmin(verifiedAdmin);
      if (verifiedAdmin && requestedAdmin) setModal({ type: 'admin', initialProductId: requestedProductId });
      else if (requestedOrderId) {
        setTab('orders');
        api('/api/orders').then(({ orders }) => {
          const order = orders?.find(item => item.id === requestedOrderId);
          if (order) setModal({ type: 'checkout', order });
        }).catch(() => { /* The orders tab displays its own load error. */ });
      }
    }).catch(() => setAdmin(false));
  }, []);
  useEffect(() => {
    if (preview) return;
    const app = telegram();
    function launch(force = false) {
      const start = app?.initDataUnsafe?.start_param || new URLSearchParams(app?.initData || '').get('start_param') || '';
      const target = productLaunch(window.location.search, start);
      if (!target || (target.key === lastLaunch.current && (force !== true || activeModal.current))) return;
      lastLaunch.current = target.key;
      linkRequest.current?.abort();
      if (target.error) { setModal({ type: 'product-error', message: 'Некорректная ссылка на товар.' }); return; }
      const controller = new AbortController(); linkRequest.current = controller;
      setModal({ type: 'product-loading' });
      api(`/api/products/${target.id}`, { signal: controller.signal }).then(product => {
        if (!controller.signal.aborted) { productUrl(product.id); setModal({ type: 'product', product }); }
      }).catch(err => {
        if (!controller.signal.aborted) setModal({ type: 'product-error', message: err.status === 404 ? 'Товар удалён или больше не доступен.' : err.message, productId: target.id });
      });
    }
    launch();
    const activated = () => launch(true);
    window.addEventListener('popstate', launch);
    window.addEventListener('pageshow', launch);
    try { app?.onEvent?.('activated', activated); } catch { /* Older clients reload on launch. */ }
    return () => { linkRequest.current?.abort(); window.removeEventListener('popstate', launch); window.removeEventListener('pageshow', launch); try { app?.offEvent?.('activated', activated); } catch { /* Older client. */ } };
  }, []);
  function toggleFavorite(id) {
    const key = String(id);
    haptic('selection');
    setFavorites(previous => {
      const next = previous.includes(key) ? previous.filter(value => value !== key) : [...previous, key];
      try { localStorage.setItem('stentecapt-favorites-v1', JSON.stringify(next)); } catch { /* Browsing is usable when storage is disabled. */ }
      return next;
    });
  }
  const isCatalog = tab === 'catalog';
  const search = isCatalog ? deferredQuery.trim().toLocaleLowerCase('ru') : '';
  let products = catalog.products.filter(product => (tab !== 'favorites' || favorites.includes(String(product.id))) && (!isCatalog || ((!category || product.category === category) && (!search || `${product.title} ${product.description || ''} ${product.size || ''}`.toLocaleLowerCase('ru').includes(search)))));
  if (isCatalog && sort === 'price-asc') products = [...products].sort((a, b) => a.price - b.price);
  else if (isCatalog && sort === 'price-desc') products = [...products].sort((a, b) => b.price - a.price);
  else if (isCatalog && sort === 'title') products = [...products].sort((a, b) => a.title.localeCompare(b.title, 'ru'));
  const title = tab === 'catalog' ? 'Наличие' : tab === 'favorites' ? 'Избранное' : 'Заказы';
  const categories = [...new Set([...catalog.categories.map(item => typeof item === 'string' ? item : item.name).filter(Boolean), ...catalog.products.map(item => item.category).filter(Boolean)])];
  function switchTab(next) { haptic('selection'); setTab(next); setQuery(''); setCategory(''); if (next !== 'orders') loadCatalog({ background: true }); window.scrollTo({ top: 0, behavior: 'instant' }); }
  function orderChanged() { setOrdersRevision(value => value + 1); loadCatalog(); }
  return <><div className="app-shell"><header className="brand-header"><Logo/>{admin ? <button className="admin-access" aria-label="Управление каталогом" title="Управление каталогом" onClick={() => { haptic(); setModal({ type: 'admin' }); }}><Icon name="edit" size={20}/></button> : null}</header>
    {preview ? <div className="preview-banner">Демо · примеры вещей · оформление отключено</div> : null}
    <main className="main-content">{tab === 'catalog' ? <h1 className="visually-hidden">Каталог</h1> : <div className="section-heading"><h1>{title}</h1></div>}
    {tab === 'orders' ? <Orders key={ordersRevision} settings={catalog.settings} preview={preview} onOpenOrder={order => setModal({ type: 'checkout', order })}/> : <>{isCatalog ? <><div className="search-sort"><label className="search-field"><Icon name="search" size={23}/><input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Поиск по каталогу" aria-label="Поиск вещей" autoComplete="off"/>{query ? <button className="clear-search" aria-label="Очистить поиск" onClick={() => setQuery('')}><Icon name="close" size={17}/></button> : null}</label><button className={`sort-button ${sort !== 'new' ? 'is-active' : ''}`} aria-label="Сортировка" onClick={() => { haptic(); setModal({ type: 'sort' }); }}><Icon name="sort" size={23}/></button></div>
    <CategorySelect categories={categories} value={category} onChange={setCategory}/></> : null}
    {loading ? <div className="product-grid loading-grid" aria-label="Загрузка каталога" aria-busy="true">{[0, 1, 2, 3].map(item => <div key={item}><div className="skeleton product-skeleton"/><div className="skeleton text-skeleton"/><div className="skeleton text-skeleton short"/></div>)}</div> : error ? <ErrorNotice onRetry={loadCatalog}>{error}</ErrorNotice> : products.length ? <div className="product-grid" key={`${tab}-${category}-${sort}-${search}`}>{products.map((product, index) => <ProductCard key={product.id} product={product} index={index} favorite={favorites.includes(String(product.id))} onFavorite={toggleFavorite} onOpen={openProduct}/>)}</div> : <EmptyState icon={tab === 'favorites' ? 'heart' : 'bag'} title={isCatalog && (query || category) ? 'Ничего не найдено' : tab === 'favorites' ? 'В избранном пока пусто' : 'Товаров пока нет'}>{isCatalog ? (query || category ? <button className="text-button" onClick={() => { setQuery(''); setCategory(''); }}>Сбросить фильтры</button> : <button className="text-button" onClick={() => openTelegram(catalog.settings.owner_username)}>Написать владельцу <Icon name="arrow" size={17}/></button>) : null}</EmptyState>}</>}
    </main><nav className="bottom-nav" aria-label="Основная навигация">{[['catalog', 'home', 'Наличие'], ['favorites', 'heart', 'Избранное'], ['orders', 'receipt', 'Заказы']].map(([key, icon, label]) => <button key={key} aria-current={tab === key ? 'page' : undefined} className={tab === key ? 'is-active' : ''} onClick={() => switchTab(key)}><Icon name={icon} size={26}/><span>{label}</span></button>)}</nav>
    </div>
    {modal?.type === 'product' ? <ProductDetail product={modal.product} settings={catalog.settings} preview={preview} favorite={favorites.includes(String(modal.product.id))} onFavorite={toggleFavorite} onBuy={product => setModal({ type: 'checkout', product })} onClose={closeProduct}/> : null}
    {modal?.type === 'product-loading' || modal?.type === 'product-error' ? <Sheet title="Товар" onClose={closeProduct} className="small-sheet"><div className="product-link-state">{modal.type === 'product-loading' ? <p role="status">Загрузка товара…</p> : <><p role="alert">{modal.message}</p><button className="button secondary" onClick={() => { closeProduct(); setTab('catalog'); }}>Открыть каталог</button></>}</div></Sheet> : null}
    {modal?.type === 'sort' ? <SortSheet value={sort} onChange={setSort} onClose={() => setModal(null)}/> : null}
    <Suspense fallback={modal && ['checkout', 'admin'].includes(modal.type) ? <div className="lazy-loading" role="status">Загрузка…</div> : null}>{modal?.type === 'checkout' && !preview ? <Checkout product={modal.product} order={modal.order} settings={catalog.settings} onClose={() => setModal(null)} onOrderChanged={orderChanged}/> : null}{modal?.type === 'admin' && admin ? <Admin initialProductId={modal.initialProductId} categories={categories} settings={catalog.settings} onClose={() => setModal(null)} onCatalogChanged={loadCatalog}/> : null}</Suspense>
    <Splash/>
  </>;
}
