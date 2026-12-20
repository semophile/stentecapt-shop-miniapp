export const telegram = () => window.Telegram?.WebApp;
export const initData = () => telegram()?.initData || '';

export function haptic(kind = 'light') {
  try {
    const feedback = telegram()?.HapticFeedback;
    if (kind === 'success' || kind === 'error') feedback?.notificationOccurred(kind);
    else if (kind === 'selection') feedback?.selectionChanged();
    else feedback?.impactOccurred(kind);
  } catch { /* Older Telegram clients may not support haptics. */ }
}

export function setupTelegram() {
  const app = telegram();
  if (!app) return;
  try {
    app.ready();
    app.expand();
    app.setHeaderColor('#f6f5f1');
    app.setBackgroundColor('#f6f5f1');
    app.setBottomBarColor?.('#f6f5f1');
  } catch { /* Browsing also works outside Telegram. */ }
}

export function openTelegram(username, start = '') {
  const safeName = String(username || '').replace(/^@/, '');
  if (!/^[A-Za-z0-9_]{5,32}$/.test(safeName)) return;
  haptic();
  const url = `https://t.me/${safeName}${start ? `?start=${encodeURIComponent(start)}` : ''}`;
  const app = telegram();
  if (app?.openTelegramLink) {
    app.openTelegramLink(url);
    if (start === 'import') app.close?.();
  }
  else window.open(url, '_blank', 'noopener,noreferrer');
}
