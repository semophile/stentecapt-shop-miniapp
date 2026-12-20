export const ADMIN_IDS = new Set([839767456, 5040335118]);
export const OWNER_USERNAME = 'amersfortcreator';
export const BOT_USERNAME = 'amersfortbot';
export const APP_URL = 'https://app8897270470.tgcloud.ai/';
export const DELIVERY_FEE = 400;
export const RESERVATION_SECONDS = 30 * 60;
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export const DEFAULT_CATEGORIES = [
  'Верхняя одежда',
  'Обувь',
  'Зипки, худи, свитшоты, лонгсливы',
  'Свитеры, джемперы, кардиганы',
  'Футболки',
  'Рубашки',
  'Брюки, джинсы',
  'Аксессуары',
  'Другое',
];

export function fail(code, status = 400, description = code) {
  const error = new Error(description);
  error.code = code;
  error.status = status;
  throw error;
}

export function isAdmin(user) {
  return ADMIN_IDS.has(Number(user?.id));
}

export function requireAdmin(user) {
  if (!isAdmin(user)) fail('forbidden', 403, 'Доступ ограничен.');
}

export function normalizeCategory(value) {
  if (typeof value !== 'string') fail('invalid_category_name');
  const name = value.normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim().split(/\s+/u).filter(Boolean).join(' ')
    .slice(0, 100);
  if (!name) fail('invalid_category_name');
  return { name, key: name.toLocaleLowerCase('ru-RU') };
}

export function discountedPrice(price, percent) {
  if (price == null) return null;
  return Math.floor((Number(price) * (100 - Number(percent)) + 50) / 100);
}

export function parsePost(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  const lines = text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const title = (lines[0] || 'Новая вещь').slice(0, 200);
  const found = new Set();
  for (const line of lines) {
    if (/(скид|достав|первые|час|процент|%)/iu.test(line) && !/(цена\s*[:—=-]\s*\d)/iu.test(line)) continue;
    const explicit = /(?<![\d.,])([1-9]\d{0,2}(?:[ \u00a0]\d{3})+|[1-9]\d{0,6})\s*(?:₽|руб(?:лей|ля|ль)?\.?|р\.?)(?=$|[\s,.!;)])/giu;
    const labeled = /(?:цена|price)\s*[:—=-]\s*([1-9]\d{0,2}(?:[ \u00a0]\d{3})+|[1-9]\d{0,6})(?![\d.,])/iu.exec(line);
    for (const match of line.matchAll(explicit)) found.add(Number(match[1].replace(/[\s\u00a0]/gu, '')));
    if (labeled) found.add(Number(labeled[1].replace(/[\s\u00a0]/gu, '')));
  }
  const get = (re) => re.exec(text)?.[1]?.trim() || '';
  const category = get(/(?:категория|category)\s*[:—=-]\s*([^\n]{1,100})/iu);
  const inferred = /ботин|обув|boot|shoe|sneaker|trainer|loafer|cossack|sandal|high[\s-]*tops?/iu.test(title) ? 'Обувь'
    : /куртк|пальто|jacke[\s-]*t?|coat|puffer|windbreaker|bomber|parka|anorak|olympic|track/iu.test(title) ? 'Верхняя одежда'
      : /свитер|джемпер|кардиган|sweater|cardigan|jumper|knit/iu.test(title) ? 'Свитеры, джемперы, кардиганы'
        : /худи|лонгслив|свитшот|зипк|hood|lo+ngsleeves?|long[\s-]*sleeves?|sweatshirt|zip|crewneck/iu.test(title) ? 'Зипки, худи, свитшоты, лонгсливы'
          : /футболк|t\s*-?\s*shirts?|tee|polo|tank[\s-]*tops?/iu.test(title) ? 'Футболки'
            : /рубашк|\bshirt\b/iu.test(title) ? 'Рубашки'
              : /брюк|джинс|trousers?|pants?|jeans?|shorts?|skirts?|flared|bootcut|klesh|wide/iu.test(title) ? 'Брюки, джинсы'
                : /scarf|шарф|belt|ремень|hat|шапк/iu.test(title) ? 'Аксессуары' : 'Другое';
  const price = found.size === 1 ? [...found][0] : null;
  return {
    title,
    description: text.slice(0, 4000),
    price: price && price <= 10000000 ? price : null,
    size: get(/(?:размер|size)\s*[:—=-]\s*([^\n]{1,40})/iu),
    measurements: get(/(?:замеры|measurements)\s*[:—=-]\s*([^\n]{1,300})/iu),
    category: category || inferred,
  };
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/gu, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

export function productAppUrl(productId) {
  return `${APP_URL}?product=${encodeURIComponent(String(productId))}`;
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function toBase64(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (let index = 0; index < input.length; index += 3) {
    const a = input[index];
    const hasB = index + 1 < input.length;
    const hasC = index + 2 < input.length;
    const b = hasB ? input[index + 1] : 0;
    const c = hasC ? input[index + 2] : 0;
    out += BASE64[a >> 2];
    out += BASE64[((a & 3) << 4) | (b >> 4)];
    out += hasB ? BASE64[((b & 15) << 2) | (c >> 6)] : '=';
    out += hasC ? BASE64[c & 63] : '=';
  }
  return out;
}

export function fromBase64(value) {
  if (typeof value !== 'string' || value.length % 4 !== 0 || value.length > 400000) fail('invalid_upload');
  const output = new Uint8Array(Math.floor(value.length * 3 / 4) - (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0));
  let offset = 0;
  for (let index = 0; index < value.length; index += 4) {
    const chars = value.slice(index, index + 4);
    const a = BASE64.indexOf(chars[0]);
    const b = BASE64.indexOf(chars[1]);
    const c = chars[2] === '=' ? 0 : BASE64.indexOf(chars[2]);
    const d = chars[3] === '=' ? 0 : BASE64.indexOf(chars[3]);
    if (a < 0 || b < 0 || c < 0 || d < 0) fail('invalid_upload');
    const bits = (a << 18) | (b << 12) | (c << 6) | d;
    if (offset < output.length) output[offset++] = (bits >> 16) & 255;
    if (offset < output.length) output[offset++] = (bits >> 8) & 255;
    if (offset < output.length) output[offset++] = bits & 255;
  }
  return output;
}

export function validMediaBytes(bytes, mime, purpose) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > MAX_UPLOAD_BYTES) return false;
  if (purpose === 'image') {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) return false;
    return (mime === 'image/jpeg' && bytes[0] === 0xff && bytes[1] === 0xd8)
      || (mime === 'image/png' && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
      || (mime === 'image/webp' && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP');
  }
  if (purpose === 'receipt') {
    return (mime === 'application/pdf' && String.fromCharCode(...bytes.slice(0, 5)) === '%PDF-')
      || (mime === 'image/jpeg' && bytes[0] === 0xff && bytes[1] === 0xd8)
      || (mime === 'image/png' && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47);
  }
  return false;
}
