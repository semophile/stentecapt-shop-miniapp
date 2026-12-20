import test from 'node:test';
import assert from 'node:assert/strict';
import { productLaunch, productLink } from '../src/product-links.js';

test('unique main Mini App links use the numeric identity', () => {
  assert.equal(productLink('amersfortbot', 17), 'https://t.me/amersfortbot?startapp=product_17');
  assert.equal(productLink('@amersfortbot', 18), 'https://t.me/amersfortbot?startapp=product_18');
  for (const id of [0,-1,NaN,'word',Infinity]) assert.equal(productLink('amersfortbot', id), '');
});
test('cold start, SDK start and refresh resolve the same product', () => {
  for (const [search,sdk] of [['?tgWebAppStartParam=product_42',''],['?startapp=product_42',''],['','product_42'],['?product=42','']]) assert.equal(productLaunch(search,sdk).id,42);
  assert.equal(productLaunch('?product=42','product_43').id,43);
  assert.equal(productLaunch('?admin=1&product=42','product_43'), null);
});
test('invalid links are distinct from no product request', () => {
  assert.equal(productLaunch('', ''), null);
  for (const raw of ['word','0','-1','1.2','9007199254740992','']) assert.equal(productLaunch('?startapp=product_' + raw).error,true);
  assert.equal(productLaunch('?product=abc').error,true);
});
