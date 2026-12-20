// Product IDs are stable database identities; titles and Telegram file IDs are never routing keys.
export function productLink(botUsername, id) {
  const username = String(botUsername || '').replace(/^@/, '');
  if (!/^[A-Za-z0-9_]{5,32}$/.test(username) || !Number.isSafeInteger(Number(id)) || Number(id) <= 0) return '';
  return `https://t.me/${username}?startapp=product_${id}`;
}

export function productLaunch(search, sdkStart = '') {
  const params = new URLSearchParams(search);
  if (params.get('admin') === '1') return null;
  const start = params.get('tgWebAppStartParam') || params.get('startapp') || sdkStart;
  const raw = start?.startsWith('product_') ? start.slice(8) : params.get('product');
  if (raw === null || raw === undefined) return null;
  if (!/^[1-9]\d{0,14}$/.test(raw) || !Number.isSafeInteger(Number(raw))) return { error: true, key: `invalid:${raw}` };
  return { id: Number(raw), key: `product:${raw}` };
}

export async function copyText(value) {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(value); return; } catch { /* Some Telegram webviews deny the async clipboard. */ }
  }
  const field = document.createElement('textarea');
  const previous = document.activeElement;
  field.value = value; field.style.cssText = 'position:fixed;opacity:0;left:0;top:0';
  document.body.append(field); field.select();
  const success = document.execCommand('copy'); field.remove(); previous?.focus();
  if (!success) throw new Error('clipboard_unavailable');
}
