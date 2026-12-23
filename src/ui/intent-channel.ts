/**
 * 跨入口的一次性意图：接收方已挂载就直接送达，否则保存最后一次请求，等它挂载后取走。
 */
export interface IntentChannel<T> {
  request(value: T): void;
  /** 取走待处理的请求；同一请求只返回一次。 */
  take(): T | undefined;
  subscribe(listener: (value: T) => void): () => void;
}

export function createIntentChannel<T>(): IntentChannel<T> {
  let pending: T | undefined;
  const listeners = new Set<(value: T) => void>();
  return {
    request(value) {
      if (listeners.size === 0) { pending = value; return; }
      for (const listener of listeners) listener(value);
    },
    take() {
      const value = pending;
      pending = undefined;
      return value;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
