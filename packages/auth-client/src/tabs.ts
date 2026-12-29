import { SessionError } from './session-api.js';

type Change = 'login' | 'logout';

// A random change marker lets a suspended tab detect switches before its
// storage event is delivered. Never write a token, user or response here.
export function createTabSync(app: string, onChange: (change: Change) => void) {
  const key = 'best:session:' + app;
  let seen: string | null | undefined;

  // Leave the marker pending for the storage event or the next ordinary request.
  function pendingChange(current = window.localStorage.getItem(key)): Change | undefined {
    if (seen === undefined || current === seen) return;
    return current?.startsWith('logout:') ? 'logout' : 'login';
  }

  function sync() {
    const current = window.localStorage.getItem(key);
    if (seen === current) return;
    const change = pendingChange(current);
    seen = current;
    if (!change) {
      window.addEventListener('storage', sync);
      window.addEventListener('pageshow', sync);
      window.addEventListener(key, sync);
    } else {
      onChange(change);
    }
  }

  function publish(change: Change) {
    const marker = change + ':' + crypto.randomUUID();
    try {
      window.localStorage.setItem(key, marker);
    } catch {
      throw new SessionError('当前会话已变更，其他标签页未能同步，请刷新页面');
    }
    seen = marker;
    // Native storage events only reach other windows.
    window.dispatchEvent(new Event(key));
  }

  async function exclusive<T>(operation: () => Promise<T>) {
    if (!window.navigator.locks) {
      throw new SessionError('当前环境无法安全同步登录状态，请使用支持 Web Locks 的安全页面');
    }
    return window.navigator.locks.request(key, async () => {
      sync();
      return operation();
    });
  }

  function dispose() {
    if (seen === undefined) return;
    window.removeEventListener('storage', sync);
    window.removeEventListener('pageshow', sync);
    window.removeEventListener(key, sync);
  }

  return { sync, pendingChange, publish, exclusive, dispose };
}
