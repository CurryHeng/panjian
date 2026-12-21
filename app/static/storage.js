// Restore saved state from the previous product name on the same origin.
function readZhuyingStorage(storage, key) {
  const current = storage.getItem(key);
  if (current !== null) return current;

  const previous = storage.getItem(key.replace(/^zhuying/, 'panjian'));
  if (previous !== null) {
    try { storage.setItem(key, previous); }
    catch { /* Restore the state even when browser storage is full. */ }
  }
  return previous;
}
