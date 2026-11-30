import { HttpError } from '../../lib/errors.js';

/** Product photos are hosted on the image CDN under the product ID. */
export function createProductImages({ config, fetch = globalThis.fetch }) {
  return {
    async load(productId) {
      const response = await fetch(`${config.imageCdn}/products/${encodeURIComponent(productId)}.png`);
      if (response.status === 404) throw new HttpError(404, 'Image not found');
      if (!response.ok) throw new HttpError(502, 'Image service unavailable');
      return { contentType: 'image/png', body: Buffer.from(await response.arrayBuffer()) };
    },
  };
}
