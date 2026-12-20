import test from 'node:test';
import assert from 'node:assert/strict';
import {
  discountedPrice,
  fromBase64,
  normalizeCategory,
  parsePost,
  toBase64,
  validMediaBytes,
} from '../tgcloud/lib/rules.js';

test('global discount uses integer half-up rounding and keeps free items at zero', () => {
  assert.equal(discountedPrice(1005, 10), 905);
  assert.equal(discountedPrice(1000, 25), 750);
  assert.equal(discountedPrice(1200, 100), 0);
  assert.equal(discountedPrice(null, 10), null);
});

test('post parser does not treat discount percentages or hours as a price', () => {
  const parsed = parsePost('striped white - blue longsleeve\nпервые 2 часа скидка 25%, цена в каталоге\nзамеры: длина 68 см');
  assert.equal(parsed.title, 'striped white - blue longsleeve');
  assert.equal(parsed.price, null);
  assert.equal(parsed.measurements, 'длина 68 см');
  assert.equal(parsed.category, 'Зипки, худи, свитшоты, лонгсливы');
  assert.equal(parsePost('Adidas black T-shirt\nЦена: 2 000').price, 2000);
});

test('category normalization collapses whitespace and rejects empty values', () => {
  assert.deepEqual(normalizeCategory('  Футболки\t   Adidas  '), { name: 'Футболки Adidas', key: 'футболки adidas' });
  assert.throws(() => normalizeCategory('  '), { code: 'invalid_category_name' });
});

test('base64 upload chunks roundtrip binary bytes', () => {
  const bytes = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
  assert.deepEqual([...fromBase64(toBase64(bytes))], [...bytes]);
});

test('file validation checks declared type and signatures', () => {
  assert.equal(validMediaBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), 'image/jpeg', 'image'), true);
  assert.equal(validMediaBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), 'image/png', 'receipt'), false);
  assert.equal(validMediaBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), 'application/pdf', 'receipt'), true);
});
