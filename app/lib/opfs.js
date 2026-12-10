// OPFS helpers: every meeting's audio lives in sessions/<id>/ (snippets) and sessions/<id>/samples/ (speaker clips).
export async function sessionDir(id, create = true) {
  const root = await navigator.storage.getDirectory();
  const s = await root.getDirectoryHandle('sessions', { create: true });
  return s.getDirectoryHandle(id, { create });
}
export async function readFile(dir, name) { return (await dir.getFileHandle(name)).getFile(); }
export async function removeSessionAudio(id, { keepSamples = true } = {}) {
  const dir = await sessionDir(id, false).catch(() => null); if (!dir) return;
  for await (const [name] of dir.entries()) if (!(keepSamples && name === 'samples')) await dir.removeEntry(name, { recursive: true }).catch(() => {});
}
export async function removeSessionAll(id) {
  const root = await navigator.storage.getDirectory();
  const s = await root.getDirectoryHandle('sessions', { create: true });
  await s.removeEntry(id, { recursive: true }).catch(() => {});
}
