import React, { useEffect, useState } from 'react';
import { api } from './api';
import { ErrorNotice } from './components';
import { haptic } from './telegram';

export default function CatalogDiscount({ onChanged }) {
  const [current, setCurrent] = useState(null);
  const [value, setValue] = useState('');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { let active = true; api('/api/admin/discount').then(data => { if (active) { setCurrent(data.percent); setValue(String(data.percent)); } }).catch(err => { if (active) setError(err.message); }); return () => { active = false; }; }, []);
  async function save() {
    if (!/^\d{1,3}$/.test(value) || Number(value) > 100) { setError('Введите целое число от 0 до 100.'); return; }
    setBusy(true); setError('');
    try { const result = await api('/api/admin/discount', { method: 'PATCH', body: { percent: Number(value) } }); setCurrent(result.percent); setOpen(false); haptic('success'); onChanged(); }
    catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  return <section className="admin-discount"><button type="button" className="admin-discount-trigger" onClick={() => { setValue(String(current ?? 0)); setOpen(v => !v); setError(''); }} aria-expanded={open}><span>Скидка на весь каталог</span><b>{current === null ? '…' : `${current}%`}</b></button>{open && <div className="admin-discount-edit"><label className="field">Процент скидки<input type="number" inputMode="numeric" min="0" max="100" step="1" value={value} onChange={event => setValue(event.target.value)} disabled={busy}/></label><p>Применится к новым заказам. Цены в уже оформленных заказах сохранятся.</p><div className="admin-confirm-actions"><button type="button" className="button primary" disabled={busy} onClick={save}>{busy ? 'Сохраняем…' : Number(value) === 0 ? 'Убрать скидку' : `Применить ${value}%`}</button><button type="button" className="button secondary" disabled={busy} onClick={() => setOpen(false)}>Отмена</button></div></div>}{error && <ErrorNotice>{error}</ErrorNotice>}</section>;
}
