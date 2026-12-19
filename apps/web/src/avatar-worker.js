// Runs in a worker thread (see avatar.js): makes the picture from the bytes it is given and says what came of it.
import { parentPort, workerData } from 'node:worker_threads';
import { makeAvatar } from './avatar-core.js';

try {
  const png = makeAvatar(Buffer.from(workerData));
  parentPort.postMessage({ png });
} catch (error) {
  parentPort.postMessage({ code: error?.code === 'bad_image' || error?.code === 'image_too_big' ? error.code : 'bad_image' });
}
