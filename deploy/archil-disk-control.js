import { MAX_FILE_BYTES } from './disk-files.js';

// The SDK drops the status that distinguishes a new disk from name reuse.
export function createDiskControl({ apiKey, region, fetchDisk = fetch }) {
  if (region !== 'aws-us-west-2') throw new Error('Unsupported disk region');
  const url = 'https://control.green.us-west-2.aws.prod.archil.com/api/disks';
  const execUrl = 'https://control.green.us-west-2.aws.prod.archil.com/api/exec';
  return {
    async create({ name, rootAttrs }) {
      const response = await fetchDisk(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ name, rootAttrs }),
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
      if (response.status !== 201) throw new Error('Archil did not confirm a newly created disk');
      const result = await response.json();
      if (result.success !== true || !/^dsk-[a-f0-9]{16}$/.test(result.data?.diskId)) {
        throw new Error('Archil did not confirm a new disk ID');
      }
      return result.data.diskId;
    },
    // The SDK reads a missing service list as an empty one. Evidence that a service is absent needs a list
    // that Archil actually returned.
    async listServices(diskId) {
      if (!/^dsk-[a-f0-9]{16}$/.test(diskId)) throw new Error('Invalid recorded disk ID');
      const response = await fetchDisk(`${url}/${diskId}/services`, {
        method: 'GET', headers: { authorization: `Bearer ${apiKey}` }, redirect: 'error', signal: AbortSignal.timeout(30_000),
      });
      if (response.status !== 200) throw new Error('Archil did not list the disk services');
      const result = await response.json();
      const services = result?.data?.services;
      if (result?.success !== true || !Array.isArray(services)
          || !services.every((item) => typeof item?.name === 'string' && typeof item.service_id === 'string')) {
        throw new Error('Archil did not return a service list');
      }
      return services.map((item) => ({ id: item.service_id, name: item.name }));
    },
    // The SDK reads the time of a service's last write as a Date, which drops its microseconds. Here it is the text that Archil sent, with
    // the image and the command from the same answer.
    async readService(diskId, serviceId) {
      if (!/^dsk-[a-f0-9]{16}$/.test(diskId) || !/^svc-[\w-]+$/.test(serviceId)) throw new Error('Invalid recorded service');
      const response = await fetchDisk(`${url}/${diskId}/services/${serviceId}`, {
        method: 'GET', headers: { authorization: `Bearer ${apiKey}` }, redirect: 'error', signal: AbortSignal.timeout(30_000),
      });
      if (response.status !== 200) throw new Error('Archil did not return the service');
      const result = await response.json();
      const service = result?.data;
      if (result?.success !== true || service?.service_id !== serviceId || typeof service.updated_at !== 'string') {
        throw new Error('Archil did not return the service and the time of its last write');
      }
      return { imageId: service.image_id, command: service.command, writtenAt: service.updated_at };
    },
    // Reads a file through the control host's files API: no S3, which Spindle's key does not reach. Archil answers
    // 501 for a link or special file, so a link is never followed. A missing file throws with status 404.
    async readFile(diskId, key) {
      validDiskId(diskId);
      if (typeof key !== 'string' || !key.split('/').every((part) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(part) && !part.includes('..'))) {
        throw new Error('Invalid file key');
      }
      const response = await fetchDisk(`${url}/${diskId}/files/${key}`, {
        method: 'GET', headers: { authorization: `Bearer ${apiKey}` }, redirect: 'error', signal: AbortSignal.timeout(120_000),
      });
      if (response.status !== 200) {
        throw Object.assign(new Error(`Archil did not return the file (HTTP ${response.status})`), { status: response.status });
      }
      return readCapped(response);
    },
    // Serverless exec on the disk, through the control host. Waits for the end: one still running after the
    // request answers 202 is followed by its id, for up to EXEC_WAIT_MS.
    async exec(diskId, command) {
      validDiskId(diskId);
      if (typeof command !== 'string') throw new Error('Invalid command');
      const response = await fetchDisk(`${url}/${diskId}/exec`, {
        method: 'POST', headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ command }), redirect: 'error', signal: AbortSignal.timeout(300_000),
      });
      let result = await answer(response, [200, 202]);
      const until = Date.now() + EXEC_WAIT_MS;
      if (response.status === 202) {
        const id = result.execId;
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(id ?? '')) throw new Error('Archil did not return an exec ID');
        for (;;) {
          if (Date.now() > until) throw new Error('The exec did not finish in time');
          const poll = await fetchDisk(`${execUrl}/${id}?wait=60`, {
            method: 'GET', headers: { authorization: `Bearer ${apiKey}` }, redirect: 'error', signal: AbortSignal.timeout(90_000),
          });
          result = await answer(poll, [200]);
          if (result.status === 'failed') throw new Error(`The exec failed: ${String(result.error ?? '').slice(0, 200)}`);
          if (result.status === 'completed') break;
          await new Promise((done) => { setTimeout(done, EXEC_POLL_PAUSE_MS); }); // in case it answers at once
        }
      }
      if (typeof result.exitCode !== 'number') throw new Error('Archil did not return an exit code');
      return { exitCode: result.exitCode, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
    },
  };
}

const EXEC_WAIT_MS = 6 * 60_000;
const EXEC_POLL_PAUSE_MS = 1000;
// Only the ID's shape: whether the disk is ours is the guard's check (archil-guard.js disk(slot)), which every
// caller goes through.
const validDiskId = (diskId) => { if (!/^dsk-[a-f0-9]{16}$/.test(diskId)) throw new Error('Invalid recorded disk ID'); };
// Nothing we write is bigger than a sealed MAX_FILE_BYTES dump; a bigger answer is refused, not buffered.
const READ_MAX_BYTES = MAX_FILE_BYTES + 1024 * 1024;
async function readCapped(response) {
  if (Number(response.headers.get('content-length') ?? 0) > READ_MAX_BYTES) throw new Error('The file is too big to read');
  const parts = [];
  let size = 0;
  for await (const part of response.body ?? []) {
    size += part.length;
    if (size > READ_MAX_BYTES) throw new Error('The file is too big to read');
    parts.push(part);
  }
  return Buffer.concat(parts);
}
async function answer(response, statuses) {
  if (!statuses.includes(response.status)) throw new Error(`Archil answered HTTP ${response.status}`);
  const body = await response.json();
  if (body?.success !== true || typeof body.data !== 'object' || body.data === null) throw new Error('Archil did not return a result');
  return body.data;
}
