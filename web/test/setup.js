// house3d: the few browser globals the modules under test touch when they load or run (no DOM):
// window (=== globalThis), location, innerWidth, add/removeEventListener, localStorage.
const store = new Map();
const storage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
  clear: () => store.clear(),
};
Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
globalThis.window = globalThis;
globalThis.location = new URL('http://localhost/?plan=demo');
globalThis.innerWidth = 1024;
globalThis.innerHeight = 768;
globalThis.addEventListener ??= () => {};
globalThis.removeEventListener ??= () => {};
