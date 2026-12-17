import { setTimeout as sleep } from 'node:timers/promises';

// The SDK's build helper retries interrupted imports. The shared-account
// deployer sends one request with an unguessable start setting and only polls.
export function createImageControl({ apiKey, region, fetchImage = fetch, wait = sleep }) {
  if (region !== 'aws-us-west-2') throw new Error('Unsupported image region');
  const api = 'https://control.green.us-west-2.aws.prod.archil.com/api/images';
  const markerEnv = 'ARCHIE_IMAGE_BUILD_NONCE';

  async function request(path, method, body) {
    const response = await fetchImage(api + path, {
      method,
      headers: { authorization: `Bearer ${apiKey}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error('Archil did not confirm the image operation');
    const result = await response.json();
    const image = result.data;
    if (result.success !== true || !image || !/^[a-f0-9]{64}$/.test(image.image_id)
        || image.private !== true || !['building', 'ready', 'failed'].includes(image.status)) {
      throw new Error('Archil did not return an identifiable private image');
    }
    return {
      imageId: image.image_id, source: image.source, status: image.status,
      marker: image.start?.env?.[markerEnv], createdAt: image.created_at,
    };
  }

  async function get(imageId) {
    if (!/^[a-f0-9]{64}$/.test(imageId)) throw new Error('Invalid recorded image ID');
    const result = await request(`/${imageId}`, 'GET');
    if (result.imageId !== imageId) throw new Error('Archil returned a different image');
    return result;
  }

  return {
    get,
    async build({ source, registryAuth, marker, onAccepted }) {
      if (!/^[a-f0-9]{64}$/.test(marker)) throw new Error('Invalid image import marker');
      let result = await request('', 'POST', {
        // Without registry_auth the image is still private to this account from creation: Archil's control plane
        // (confirmed with Archil, 2026-12-16) makes an image private when it has registry credentials, a Dockerfile
        // or a start command, and scopes its ID to the account. Every import here sends the start command below.
        source, ...(registryAuth ? { registry_auth: registryAuth } : {}),
        start: { command: 'exec sleep 3600', ready_command: 'true', env: { [markerEnv]: marker } },
      });
      const id = result.imageId;
      const check = () => {
        if (result.marker !== marker || result.source !== source) {
          throw new Error('The imported image does not match the confirmed request');
        }
      };
      check();
      await onAccepted(result);
      for (let attempt = 0; result.status === 'building' && attempt < 360; attempt++) {
        await wait(5000);
        result = await get(id);
        check();
      }
      if (result.status !== 'ready') throw new Error('The imported image did not become ready');
      return result;
    },
  };
}
