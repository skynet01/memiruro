// Redis boundary double. Records the exact hashes and expirations sent by the service.
module.exports = function () {
  const hashes = new Map();
  const ttls = new Map();
  const redis = {
    hGet: async (key, field) => hashes.get(key)?.get(field),
    hGetAll: async key => Object.fromEntries(hashes.get(key) || []),
    hLen: async key => hashes.get(key)?.size || 0,
    hSet: async (key, field, value) => {
      if (!hashes.has(key)) hashes.set(key, new Map());
      for (const [f, v] of typeof field === 'string' ? [[field, value]] : Object.entries(field)) hashes.get(key).set(f, v);
    },
    hDel: async (key, field) => hashes.get(key)?.delete(field),
    expire: async (key, ttl) => { ttls.set(key, ttl); },
    del: async key => { hashes.delete(key); ttls.delete(key); },
    rename: async (a, b) => { hashes.set(b, hashes.get(a)); hashes.delete(a); ttls.set(b, ttls.get(a)); ttls.delete(a); },
    multi: () => {
      const commands = [];
      const tx = {};
      for (const method of ['hSet', 'hDel', 'expire', 'rename']) tx[method] = (...args) => { commands.push(() => redis[method](...args)); return tx; };
      tx.exec = async () => { for (const fn of commands) await fn(); };
      return tx;
    }
  };
  return { redis, hashes, ttls };
};
