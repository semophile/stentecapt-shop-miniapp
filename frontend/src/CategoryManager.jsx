import React, { useState } from 'react';
import { api } from './api';
import { ErrorNotice, Icon } from './components';

export function CategoryCreator({ onCreated, onCancel }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function create() {
    if (!name.trim() || busy) return;
    setBusy(true); setError('');
    try { const category = await api('/api/admin/categories', { method: 'POST', body: { name } }); setName(''); onCreated(category); }
    catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  return <div className="category-create"><label className="field">Новая категория<div className="admin-inline"><input aria-label="Название новой категории" value={name} onChange={e => setName(e.target.value)} maxLength={100} placeholder="Название" onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); create(); } }}/><button type="button" className="admin-square accent-square" aria-label="Добавить категорию" disabled={busy || !name.trim()} onClick={create}><Icon name="plus"/></button>{onCancel && <button type="button" className="admin-square" aria-label="Отменить создание" onClick={onCancel}><Icon name="close"/></button>}</div></label>{error && <ErrorNotice>{error}</ErrorNotice>}</div>;
}

export default function CategoryManager({ categories, onChanged }) {
  const [editing, setEditing] = useState(null);
  const [name, setName] = useState('');
  const [removing, setRemoving] = useState(null);
  const [destination, setDestination] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function mutate(path, method, body) {
    setBusy(true); setError('');
    try { await api(path, { method, body }); setEditing(null); setRemoving(null); await onChanged(); }
    catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  return <div className="sheet-scroll admin-body"><CategoryCreator onCreated={onChanged}/>{error && <ErrorNotice>{error}</ErrorNotice>}<div className="admin-category-list">{categories.map(category => <div className="admin-category-item" key={category.id}>{editing === category.id ? <div className="admin-inline"><input aria-label="Название категории" value={name} onChange={e => setName(e.target.value)} maxLength={100}/><button type="button" className="admin-square" aria-label="Сохранить название" disabled={busy || !name.trim()} onClick={() => mutate(`/api/admin/categories/${category.id}`, 'PATCH', { name })}><Icon name="check"/></button><button type="button" className="admin-square" aria-label="Отменить переименование" onClick={() => setEditing(null)}><Icon name="close"/></button></div> : <div className="admin-category-row"><div><b>{category.name}</b><small>Товаров: {category.product_count}</small></div><button type="button" className="admin-square" aria-label={`Переименовать ${category.name}`} disabled={busy} onClick={() => { setEditing(category.id); setName(category.name); setRemoving(null); setError(''); }}><Icon name="edit" size={19}/></button><button type="button" className="admin-square danger" aria-label={`Удалить ${category.name}`} disabled={busy} onClick={() => { setRemoving(category.id); setDestination(''); setEditing(null); setError(''); }}><Icon name="trash" size={19}/></button></div>}{removing === category.id && <div className="admin-confirm"><p>Удалить «{category.name}»?</p>{category.product_count > 0 && <label className="field">Перенести товары в<select value={destination} onChange={e => setDestination(e.target.value)}><option value="">Выберите категорию</option>{categories.filter(c => c.id !== category.id).map(c => <option value={c.id} key={c.id}>{c.name}</option>)}</select></label>}<div className="admin-confirm-actions"><button type="button" className="button danger-button" disabled={busy || (category.product_count > 0 && !destination)} onClick={() => mutate(`/api/admin/categories/${category.id}`, 'DELETE', destination ? { move_to_id: Number(destination) } : {})}>Удалить</button><button type="button" className="button secondary" disabled={busy} onClick={() => setRemoving(null)}>Отмена</button></div></div>}</div>)}</div></div>;
}
