import { api, EndpointError, fetch, InputFile } from 'sdk';
import { importAdminMessage } from '../lib/shop.js';
import { fromBase64, isAdmin } from '../lib/rules.js';

const MAX_BATCH = 24;
const MAX_IMAGES_PER_POST = 12;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const TELEGRAM_CDN_IMAGE = /^https:\/\/cdn\d+\.telesco\.pe\/file\/[A-Za-z0-9_-]+\.(?:jpg|jpeg|png|webp)$/iu;

async function downloadImage(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Image download failed (${response.status}).`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_IMAGE_BYTES) throw new Error('Image is larger than 10 MB.');
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

function decodeImage(image) {
  const mime = image?.mime;
  const encoded = image?.data;
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)
    || typeof encoded !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded)
    || encoded.length > Math.ceil(MAX_IMAGE_BYTES * 4 / 3)) {
    throw new Error('Invalid image payload.');
  }
  const bytes = fromBase64(encoded);
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) throw new Error('Image is larger than 10 MB.');
  return { bytes, mime };
}

function shortError(error) {
  return String(error?.description || error?.message || 'Import failed').slice(0, 180);
}

export default async function (input, ctx) {
  const user = ctx?.initData?.user;
  if (!isAdmin(user)) throw new EndpointError('Доступ ограничен.', { code: 'forbidden', status: 403 });

  const posts = Array.isArray(input?.posts) ? input.posts : [];
  if (!posts.length || posts.length > MAX_BATCH) {
    throw new EndpointError(`Передайте от 1 до ${MAX_BATCH} публикаций.`, { code: 'invalid_import_batch', status: 400 });
  }

  const results = [];
  const photos = [];
  for (const post of posts) {
    const postId = Number(post?.post_id);
    const title = typeof post?.title === 'string' ? post.title.trim().slice(0, 200) : '';
    const images = Array.isArray(post?.images) ? post.images : [];
    const imageUrls = Array.isArray(post?.image_urls) ? [...new Set(post.image_urls)] : [];
    const imageCount = images.length || imageUrls.length;
    const result = { source_id: Number.isInteger(postId) ? postId : null, product_id: null, title };
    results.push(result);

    if (!Number.isInteger(postId) || postId < 1 || !title || !imageCount || imageCount > MAX_IMAGES_PER_POST
      || (images.length && images.some((image) => typeof image?.data !== 'string'
        || !['image/jpeg', 'image/png', 'image/webp'].includes(image?.mime)))
      || (!images.length && imageUrls.some((url) => typeof url !== 'string' || !TELEGRAM_CDN_IMAGE.test(url)))) {
      result.error = 'invalid_post_data';
      continue;
    }

    try {
      for (let index = 0; index < imageCount; index += 1) {
        const { bytes, mime } = images.length
          ? decodeImage(images[index])
          : { bytes: await downloadImage(imageUrls[index]), mime: 'image/jpeg' };
        const extension = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
        photos.push({ postId, title, index, mime, file: new InputFile(bytes, `${postId}-${index + 1}.${extension}`, { type: mime }), result });
      }
    } catch (error) {
      result.error = 'invalid_image';
      result.message = shortError(error);
    }
  }

  for (let start = 0; start < photos.length; start += 10) {
    const batch = photos.slice(start, start + 10);
    let sentMessages = [];
    try {
      sentMessages = batch.length === 1
        ? [await api.sendPhoto({
          chat_id: Number(user.id), photo: batch[0].file,
          ...(batch[0].index === 0 ? { caption: batch[0].title } : {}), disable_notification: true,
        })]
        : await api.sendMediaGroup({
          chat_id: Number(user.id),
          media: batch.map((photo) => ({
            type: 'photo', media: photo.file,
            ...(photo.index === 0 ? { caption: photo.title } : {}),
          })),
          disable_notification: true,
        });

      for (let index = 0; index < sentMessages.length; index += 1) {
        const photo = batch[index];
        try {
          const imported = await importAdminMessage({
            ...sentMessages[index],
            caption: photo.index === 0 ? photo.title : '',
            text: '',
            media_group_id: `amersfortt_${photo.postId}`,
            forward_origin: { type: 'channel', chat: { id: '@amersfortt' }, message_id: photo.postId },
          }, user, { notify: false, cleanDescription: true });
          if (imported?.product_id != null) photo.result.product_id = Number(imported.product_id);
        } catch (error) {
          photo.result.error = 'import_failed';
          photo.result.message = shortError(error);
        }
      }
    } catch (error) {
      const message = shortError(error);
      for (const photo of batch) {
        if (!photo.result.error) {
          photo.result.error = error?.code || 'import_failed';
          photo.result.message = message;
        }
      }
      console.warn('CHANNEL_IMPORT_FAILED', { sourceIds: [...new Set(batch.map((photo) => photo.postId))], code: error?.code || null, message });
    } finally {
      for (const sent of sentMessages) {
        try { await api.deleteMessage({ chat_id: Number(user.id), message_id: sent.message_id }); } catch { /* Stored file_id remains valid. */ }
      }
    }
  }

  return {
    imported: results.filter((result) => result.product_id != null).length,
    failed: results.filter((result) => result.error).length,
    results,
  };
}
