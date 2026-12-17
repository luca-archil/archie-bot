// Rehearsal teardown preserves mounted storage and the sandbox record.
export function sandboxIsInactive(sandbox, { id, name }) {
  return sandbox != null && sandbox.id === id && sandbox.name === name && ['stopped', 'failed', 'exited'].includes(sandbox.status);
}

export async function stopRehearsalSandbox(api, id, name) {
  if (!id) return;
  const entry = { id, name };
  const before = await api.getSandbox(id);
  if (before?.id !== id || before.name !== name) throw new Error(`Sandbox ${id} could not be verified against the rehearsal record`);
  if (sandboxIsInactive(before, entry)) return;
  await api.stopSandbox(id);
  const after = await api.getSandbox(id);
  if (!sandboxIsInactive(after, entry)) {
    throw new Error(`Sandbox ${id} did not reach a verified stopped state`);
  }
}
