// The SDK drops the status that distinguishes a new disk from name reuse.
export function createDiskControl({ apiKey, region, fetchDisk = fetch }) {
  if (region !== 'aws-us-west-2') throw new Error('Unsupported disk region');
  const url = 'https://control.green.us-west-2.aws.prod.archil.com/api/disks';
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
  };
}
