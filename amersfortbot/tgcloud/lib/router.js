import { EndpointError } from 'sdk';
import {
  cancelOrder,
  createCategory,
  createOrder,
  deleteCategory,
  endpointError,
  ensureInitialized,
  finishUpload,
  getCatalog,
  getDiscount,
  getMediaData,
  getProduct,
  listAdminProducts,
  listCategories,
  listOrders,
  removeProduct,
  renameCategory,
  setDiscount,
  startUpload,
  addUploadPart,
  updateProduct,
} from './shop.js';
import { isAdmin, fail } from './rules.js';

function getPath(value) {
  const raw = typeof value === 'string' ? value : '';
  const [pathname = '/', queryString = ''] = raw.split('?', 2);
  const query = {
    get(name) {
      for (const pair of queryString.split('&')) {
        const separator = pair.indexOf('=');
        const key = separator < 0 ? pair : pair.slice(0, separator);
        if (key === name) return separator < 0 ? '' : pair.slice(separator + 1);
      }
      return null;
    },
  };
  return { pathname, query };
}

function requireJsonBody(body) {
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}

export async function dispatchApi(input, user) {
  if (!user || !Number.isInteger(Number(user.id))) fail('unauthorized', 401, 'Откройте приложение через Telegram.');
  await ensureInitialized();
  const method = String(input?.method || 'GET').toUpperCase();
  const { pathname, query } = getPath(input?.path);
  const body = requireJsonBody(input?.body);
  if (pathname.startsWith('/api/admin/') && !isAdmin(user)) fail('forbidden', 403);

  try {
    if (method === 'GET' && pathname === '/api/health') return { ok: true };
    if (method === 'GET' && pathname === '/api/catalog') return getCatalog();
    if (method === 'GET' && pathname === '/api/me') return { user, is_admin: isAdmin(user) };
    if (method === 'GET' && pathname === '/api/orders') return listOrders(user.id);
    if (method === 'POST' && pathname === '/api/orders') return createOrder(user, body);
    if (method === 'GET' && pathname === '/api/admin/products') return listAdminProducts();
    if (method === 'GET' && pathname === '/api/admin/discount') return getDiscount();
    if (method === 'PATCH' && pathname === '/api/admin/discount') {
      if (!isAdmin(user)) fail('forbidden', 403);
      return setDiscount(body.percent);
    }
    if (method === 'GET' && pathname === '/api/admin/categories') {
      if (!isAdmin(user)) fail('forbidden', 403);
      return { categories: await listCategories() };
    }
    if (method === 'POST' && pathname === '/api/admin/categories') {
      if (!isAdmin(user)) fail('forbidden', 403);
      return createCategory(body.name);
    }

    let match = /^\/api\/media\/(\d+)$/u.exec(pathname);
    if (method === 'GET' && match) return getMediaData(Number(match[1]), query.get('thumb') === '1', user);

    match = /^\/api\/products\/(\d+)$/u.exec(pathname);
    if (method === 'GET' && match) return getProduct(Number(match[1]), isAdmin(user));

    match = /^\/api\/admin\/categories\/(\d+)$/u.exec(pathname);
    if (match && !isAdmin(user)) fail('forbidden', 403);
    if (method === 'PATCH' && match) return renameCategory(Number(match[1]), body.name);
    if (method === 'DELETE' && match) return deleteCategory(Number(match[1]), body.move_to_id ?? null);

    match = /^\/api\/admin\/products\/(\d+)$/u.exec(pathname);
    if (match && !isAdmin(user)) fail('forbidden', 403);
    if (method === 'PATCH' && match) return updateProduct(Number(match[1]), body);
    if (method === 'DELETE' && match) return removeProduct(Number(match[1]));

    match = /^\/api\/orders\/(\d+)\/cancel$/u.exec(pathname);
    if (method === 'POST' && match) return cancelOrder(Number(match[1]), Number(user.id));

    if (method === 'POST' && pathname === '/api/uploads/start') return startUpload(user, body);
    if (method === 'POST' && pathname === '/api/uploads/part') return addUploadPart(user, body);
    if (method === 'POST' && pathname === '/api/uploads/finish') return finishUpload(user, body);

    if (method === 'POST' && /^\/api\/orders\/\d+\/receipt$/u.test(pathname)) {
      fail('invalid_upload', 400, 'Выберите файл ещё раз.');
    }
    fail('not_found', 404, 'Не удалось выполнить запрос. Обновите приложение.');
  } catch (error) {
    if (error instanceof EndpointError) throw error;
    throw endpointError(error);
  }
}
