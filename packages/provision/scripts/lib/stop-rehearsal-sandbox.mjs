// Rehearsal teardown preserves mounted storage and the sandbox record.
export function sandboxIsInactive(sandbox) {
  return !sandbox || ['stopped', 'failed', 'exited'].includes(sandbox.status);
}

export async function stopRehearsalSandbox(api, id, name) {
  if (!id) return;
  const before = await api.getSandbox(id);
  if (before && (before.id !== id || before.name !== name)) throw new Error(`Sandbox ${id} does not match the rehearsal record`);
  if (sandboxIsInactive(before)) return;
  await api.stopSandbox(id);
  const after = await api.getSandbox(id);
  if (!sandboxIsInactive(after) || (after && (after.id !== id || after.name !== name))) {
    throw new Error(`Sandbox ${id} did not reach a verified stopped state`);
  }
}
