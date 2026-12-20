import {
  blob,
  index,
  integer,
  json,
  sql,
  table,
  text,
  uniqueIndex,
} from 'sdk/db';

export const products = table('products', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  sourceKey: text('source_key').unique(),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  category: text('category').notNull().default('Другое'),
  size: text('size').notNull().default(''),
  measurements: text('measurements').notNull().default(''),
  price: integer('price'),
  images: json('images').notNull().default([]),
  status: text('status').notNull().default('draft'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  deletedAt: integer('deleted_at'),
}, (t) => ({
  catalog: index('products_catalog').on(t.status, t.createdAt, t.id),
}));

export const categories = table('categories', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  nameKey: text('name_key').notNull().unique(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const settings = table('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const media = table('media', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  fileId: text('file_id').notNull(),
  thumbFileId: text('thumb_file_id').notNull(),
  mime: text('mime').notNull().default('image/jpeg'),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  fileId: uniqueIndex('media_file_id').on(t.fileId),
}));

export const orders = table('orders', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').notNull(),
  username: text('username').notNull().default(''),
  requestKey: text('request_key').notNull(),
  productId: integer('product_id').notNull(),
  productTitle: text('product_title').notNull(),
  productSize: text('product_size').notNull().default(''),
  productPrice: integer('product_price').notNull(),
  deliveryFee: integer('delivery_fee').notNull().default(400),
  total: integer('total').notNull(),
  payment: json('payment').notNull(),
  fullName: text('full_name').notNull(),
  phone: text('phone').notNull(),
  city: text('city').notNull(),
  ozonAddress: text('ozon_address').notNull(),
  email: text('email').notNull().default(''),
  status: text('status').notNull().default('awaiting_receipt'),
  receiptFileId: text('receipt_file_id'),
  receiptMime: text('receipt_mime'),
  receiptType: text('receipt_type'),
  receiptBytes: blob('receipt_bytes', { mode: 'bytes' }),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, (t) => ({
  idem: uniqueIndex('orders_user_request').on(t.userId, t.requestKey),
  userCreated: index('orders_user_created').on(t.userId, t.createdAt),
  activeProduct: uniqueIndex('orders_active_product').on(t.productId)
    .where(sql`status IN ('awaiting_receipt', 'pending_payment', 'paid')`),
}));

export const adminMessages = table('admin_messages', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  orderId: integer('order_id').notNull(),
  chatId: integer('chat_id').notNull(),
  messageId: integer('message_id').notNull(),
  mediaKind: text('media_kind').notNull().default('text'),
}, (t) => ({
  uniqueMessage: uniqueIndex('admin_message_unique').on(t.orderId, t.chatId, t.messageId),
  order: index('admin_message_order').on(t.orderId),
}));

export const importGroups = table('import_groups', {
  groupKey: text('group_key').primaryKey(),
  productId: integer('product_id'),
  caption: text('caption').notNull().default(''),
  createdAt: integer('created_at').notNull(),
});

export const importSources = table('import_sources', {
  sourceKey: text('source_key').primaryKey(),
  productId: integer('product_id').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const uploadSessions = table('upload_sessions', {
  uploadId: text('upload_id').primaryKey(),
  ownerId: integer('owner_id').notNull(),
  purpose: text('purpose').notNull(),
  targetId: integer('target_id'),
  filename: text('filename').notNull(),
  mime: text('mime').notNull(),
  size: integer('size').notNull(),
  totalParts: integer('total_parts').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const uploadParts = table('upload_parts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  uploadId: text('upload_id').notNull(),
  partIndex: integer('part_index').notNull(),
  bytes: blob('bytes', { mode: 'bytes' }).notNull(),
}, (t) => ({
  part: uniqueIndex('upload_part_unique').on(t.uploadId, t.partIndex),
}));
