import { EndpointError } from 'sdk';
import { dispatchApi } from '../lib/router.js';
import { endpointError } from '../lib/shop.js';

export default async function (input, ctx) {
  try {
    return await dispatchApi(input, ctx.initData.user);
  } catch (error) {
    if (error instanceof EndpointError) throw error;
    console.error('API endpoint error', error?.stack || error);
    throw endpointError(error);
  }
}
