import React, { useEffect, useState } from 'react';
import { api } from './api';
import { CopyProductLink, ErrorNotice, Icon, ResolvedImage } from './components';
import { haptic } from './telegram';
import { CategoryCreator } from './CategoryManager';

export default function ProductEditor({ product, botUsername, categories, onCategoriesChanged, onSaved, onBack, onDirtyChange }) {
  const initial = { title: product.title, price: product.price ?? '', size: product.size || '', category: product.category || '', measurements: product.measurements || '', description: product.description || '', status: product.status, images: product.images || [] };
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [creatingCategory, setCreatingCategory] = useState(false);
  const locked = ['reserved', 'sold'].includes(product.status);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  useEffect(() => { onDirtyChange(dirty || uploading); }, [dirty, uploading, onDirtyChange]);
  function change(key, value) { setDraft(current => ({ ...current, [key]: value })); }
  async function save(event) {
    event.preventDefault(); setError('');
    if (draft.status === 'available' && (!(Number(draft.price) > 0) || !draft.images.length)) { setError('Для публикации нужны цена и хотя бы одно фото.'); return; }
    setBusy(true);
    try { await api(`/api/admin/products/${product.id}`, { method: 'PATCH', body: { ...draft, price: draft.price === '' ? null : Number(draft.price) } }); haptic('success'); onSaved(); }
    catch (err) { setError(err.message); haptic('error'); } finally { setBusy(false); }
  }
  async function upload(event) {
    const files = [...event.target.files]; event.target.value = '';
    if (!files.length) return;
    if (files.length + draft.images.length > 12) { setError('Можно добавить до 12 фотографий.'); return; }
    if (files.some(file => file.size > 10 * 1024 * 1024 || !['image/jpeg', 'image/png', 'image/webp'].includes(file.type))) { setError('Выберите JPG, PNG или WebP до 10 МБ.'); return; }
    setUploading(true); setError('');
    try { for (const file of files) { const body = new FormData(); body.append('file', file); const result = await api('/api/admin/images', { method: 'POST', body }); setDraft(current => ({ ...current, images: [...current.images, result.image] })); } haptic('success'); }
    catch (err) { setError(err.message); } finally { setUploading(false); }
  }
  function move(index, delta) { const images = [...draft.images]; [images[index], images[index + delta]] = [images[index + delta], images[index]]; change('images', images); haptic(); }
  async function remove() {
    setBusy(true); setError('');
    try { await api(`/api/admin/products/${product.id}`, { method: 'DELETE' }); haptic('success'); onSaved(); }
    catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  return <form className="admin-editor" onSubmit={save}><div className="sheet-scroll admin-body"><button type="button" className="text-button admin-back" disabled={busy || uploading} onClick={onBack}><Icon name="back" size={18}/>Все товары</button>{locked && <p className="admin-lock">{product.status === 'reserved' ? 'Товар забронирован. Редактирование доступно после завершения заказа.' : 'Товар продан. Карточка доступна для просмотра.'}</p>}<CopyProductLink productId={product.id} botUsername={botUsername}/><fieldset disabled={busy || uploading || locked}><div className="admin-section-label">Фотографии <span>{draft.images.length}/12</span></div><div className="admin-photos">{draft.images.map((image, index) => <div className="admin-photo" key={`${image}-${index}`}><div className="admin-photo-visual"><ResolvedImage src={image} alt={`Фото ${index + 1}`}/>{index === 0 && <span className="admin-cover">Обложка</span>}<button type="button" className="admin-photo-remove" aria-label={`Удалить фото ${index + 1}`} onClick={() => change('images', draft.images.filter((_, i) => i !== index))}><Icon name="close" size={17}/></button></div><div className="admin-photo-controls"><button type="button" aria-label={`Фото ${index + 1} влево`} disabled={index === 0} onClick={() => move(index, -1)}><Icon name="back" size={18}/></button><span>{index + 1}</span><button type="button" aria-label={`Фото ${index + 1} вправо`} disabled={index === draft.images.length - 1} onClick={() => move(index, 1)}><Icon name="back" className="rotate-right" size={18}/></button></div></div>)}{draft.images.length < 12 && <label className="admin-photo-add"><Icon name="plus" size={26}/><span>{uploading ? 'Загрузка…' : 'Добавить фото'}</span><input type="file" multiple accept="image/jpeg,image/png,image/webp" aria-label="Добавить фотографии" onChange={upload}/></label>}</div><label className="field">Название<input value={draft.title} onChange={e => change('title', e.target.value)} required minLength={2} maxLength={200}/></label><div className="admin-field-pair"><label className="field">Цена, ₽<input type="number" inputMode="numeric" value={draft.price} onChange={e => change('price', e.target.value)} min="1" max="10000000" step="1" placeholder="Не указана"/></label><label className="field">Размер<input value={draft.size} onChange={e => change('size', e.target.value)} maxLength={40} placeholder="Например, M"/></label></div><label className="field">Категория<div className="admin-inline"><select value={draft.category} onChange={e => change('category', e.target.value)} required><option value="" disabled>Выберите категорию</option>{categories.map(c => <option key={c.id} value={c.name}>{c.name}</option>)}</select><button type="button" className="admin-square" aria-label="Создать категорию" onClick={() => setCreatingCategory(value => !value)}><Icon name="plus"/></button></div></label>{creatingCategory && <CategoryCreator onCreated={category => { change('category', category.name); setCreatingCategory(false); onCategoriesChanged(); }} onCancel={() => setCreatingCategory(false)}/>}<details className="admin-details"><summary>Описание и замеры<Icon name="chevron" size={18}/></summary><label className="field">Описание<textarea value={draft.description} onChange={e => change('description', e.target.value)} rows={4} maxLength={4000}/></label><label className="field">Замеры<textarea value={draft.measurements} onChange={e => change('measurements', e.target.value)} rows={3} maxLength={300}/></label></details><label className="field">Статус<select value={draft.status} onChange={e => change('status', e.target.value)}>{locked ? <option value={draft.status}>{product.status === 'sold' ? 'Продано' : 'Бронь'}</option> : <><option value="available">В продаже</option><option value="draft">Черновик</option><option value="hidden">Скрыто</option></>}</select></label></fieldset>{error && <ErrorNotice>{error}</ErrorNotice>}<div className="admin-delete-area">{deleting ? <div className="admin-confirm"><p>Удалить товар из каталога?</p><small>История заказов сохранится.</small><div className="admin-confirm-actions"><button type="button" className="button danger-button" disabled={busy} onClick={remove}>Удалить товар</button><button type="button" className="button secondary" disabled={busy} onClick={() => setDeleting(false)}>Отмена</button></div></div> : <button type="button" className="text-button danger" disabled={busy || uploading || product.status === 'reserved'} onClick={() => setDeleting(true)}><Icon name="trash" size={18}/>Удалить товар</button>}</div></div><footer className="sheet-footer"><button type="submit" className="button primary" disabled={busy || uploading || locked}>{uploading ? 'Загружаем фото…' : busy ? 'Сохраняем…' : 'Сохранить'}<Icon name="check" size={19}/></button></footer></form>;
}
