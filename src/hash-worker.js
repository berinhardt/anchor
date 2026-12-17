import crypto from 'node:crypto';
import fs from 'node:fs';
import { parentPort } from 'node:worker_threads';

async function hashFile(filePath) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return hash.digest('hex');
}

parentPort.on('message', async (message) => {
  const { id, path: filePath } = message;
  try {
    const sha256 = await hashFile(filePath);
    parentPort.postMessage({ id, ok: true, sha256 });
  } catch (error) {
    parentPort.postMessage({
      id,
      ok: false,
      code: error?.code,
      name: error?.name,
      message: error?.message ?? String(error),
    });
  }
});
