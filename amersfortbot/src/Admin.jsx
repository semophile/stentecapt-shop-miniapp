import React, { useEffect, useRef, useState } from 'react';
import { api, money } from './api';
import { CopyProductLink, EmptyState, ErrorNotice, Icon, ImageFrame, Sheet } from './components';
import { haptic, openTelegram } from './telegram';
import CategoryManager from './CategoryManager';
import ProductEditor from './ProductEditor';
import './admin.css';
import CatalogDiscount from './CatalogDiscount';

const labels = { draft: 'Черновик', available: 'В продаже', hidden: 'Скрыто', reserved: 'Бронь', sold: 'Продано' };

export default function Admin({ settings, onClose, onCatalogChanged, initialProductId }) {
  const [products, setProducts] = useState([]);
  const [categories, setCategories] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(null);
  const [tab, setTab] = useState('products');
  const [filter, setFilter] = useState('');
  const [search, setSearch] = useState('');
  const [dirty, setDirty] = useState(false);
  const [discard, setDiscard] = useState(null);
  const initialSelectionDone = useRef(false);
  async function loadCategories() {
    const result = await api('/api/admin/categories'); setCategories(result.categories || []);
  }
  async function load() {
    setLoading(true); setError('');
    try {
      const [result, categoryResult] = await Promise.all([api('/api/admin/products'), api('/api/admin/categories')]);
      const next = result.products || []; setProducts(next); setCategories(categoryResult.categories || []);
      if (!initialSelectionDone.current) { initialSelectionDone.current = true; if (initialProductId) setEditing(next.find(product => product.id === initialProductId) || null); }
    } catch (err) { setError(err.message); } finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);
  async function categoriesChanged() { await loadCategories(); onCatalogChanged(); }
  function updated() { setDirty(false); setEditing(null); load(); onCatalogChanged(); }
  function requestExit(destination) { if (dirty) { setDiscard(destination); return false; } if (destination === 'list') setEditing(null); return true; }
  const shown = products.filter(product => (!filter || product.status === filter) && (!search || `${product.title} ${product.category || ''} ${product.size || ''}`.toLocaleLowerCase('ru').includes(search.toLocaleLowerCase('ru'))));
  return <Sheet title={editing ? 'Карточка товара' : 'Управление'} onClose={onClose} onBeforeClose={() => requestExit('close')} className="admin-sheet admin-workspace">{editing ? <ProductEditor key={editing.id} product={editing} botUsername={settings.bot_username} categories={categories} onCategoriesChanged={categoriesChanged} onSaved={updated} onBack={() => requestExit('list')} onDirtyChange={setDirty}/> : <><div className="admin-tabs" role="tablist" aria-label="Управление"><button role="tab" aria-selected={tab === 'products'} onClick={() => { setTab('products'); haptic(); }}>Товары <span>{products.length}</span></button><button role="tab" aria-selected={tab === 'categories'} onClick={() => { setTab('categories'); haptic(); }}>Категории <span>{categories.length}</span></button></div>{loading ? <div className="admin-body" role="status">Загрузка…</div> : error ? <div className="admin-body"><ErrorNotice onRetry={load}>{error}</ErrorNotice></div> : tab === 'categories' ? <CategoryManager categories={categories} onChanged={async () => { await load(); onCatalogChanged(); }}/> : <div className="sheet-scroll admin-body"><CatalogDiscount onChanged={onCatalogChanged}/><div className="admin-toolbar"><label className="search-field"><Icon name="search" size={20}/><input type="search" aria-label="Поиск товаров" placeholder="Поиск товаров" value={search} onChange={e => setSearch(e.target.value)}/></label><select aria-label="Фильтр статуса" value={filter} onChange={e => setFilter(e.target.value)}><option value="">Все статусы</option>{Object.entries(labels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></div><button type="button" className="admin-import" onClick={() => openTelegram(settings.bot_username, 'import')}><Icon name="plus" size={19}/>Добавить из поста<Icon name="arrow" size={18}/></button>{!shown.length ? <EmptyState title={search || filter ? 'Ничего не найдено' : 'Товаров пока нет'}/> : <div className="admin-items">{shown.map(product => <div key={product.id} className="admin-item-row"><button type="button" className="admin-item" onClick={() => { haptic(); setEditing(product); }}><ImageFrame product={product} src={product.thumbnails?.[0] || product.images?.[0]}/><span className="admin-item-copy"><b>{product.title}</b><span>{product.price ? money(product.price) : 'Цена не указана'}{product.size ? ` · ${product.size}` : ''}</span><small className={`admin-badge status-${product.status}`}>{labels[product.status] || product.status}</small></span><Icon name="back" className="rotate-right" size={18}/></button><CopyProductLink productId={product.id} botUsername={settings.bot_username} compact/></div>)}</div>}</div>}</>}{discard && <div className="admin-discard" role="alert"><p>Есть несохранённые изменения.</p><div><button type="button" className="button secondary" onClick={() => setDiscard(null)}>Продолжить</button><button type="button" className="button danger-button" onClick={() => { const destination = discard; setDiscard(null); setDirty(false); if (destination === 'close') onClose(); else setEditing(null); }}>Выйти без сохранения</button></div></div>}</Sheet>;
}

