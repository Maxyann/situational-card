(() => {
  "use strict";

  // Keep an unsent result across a tab close or service-worker restart. SQLite is
  // the shared archive used by the video and the review page.
  let opening, syncing;
  let hasPending = true, queueVersion = 0, nextRetry = 0, hostOffline = false;
  const sending = new Map();
  function database() {
    if (!opening) opening = new Promise((resolve, reject) => {
      const request = indexedDB.open("suimu-translation-outbox", 2);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("pending")) db.createObjectStore("pending", {keyPath:"id"});
        if (!db.objectStoreNames.contains("preferred")) db.createObjectStore("preferred");
        if (!db.objectStoreNames.contains("sync")) db.createObjectStore("sync");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch(error => { opening = null; throw error; });
    return opening;
  }

  async function store(name, mode, operation) {
    const db = await database();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(name, mode);
      const request = operation(transaction.objectStore(name));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  const clean = value => value.trim().replace(/\s+/g, " ").replace(/[’‘]/g, "'").toLowerCase();
  function key(target, provider) {
    return JSON.stringify([target.videoId, target.startMs, clean(target.language).replaceAll("_", "-"),
      target.scope, clean(target.text), clean(target.cue), target.occurrence ?? null, ...(provider ? [provider] : [])]);
  }

  function preferred(a, b) {
    if (a?.status !== "ok") return b?.status === "ok" ? b : null;
    if (b?.status !== "ok") return a;
    if (a.provider !== b.provider) return a.provider === "model" ? a : b;
    return Date.parse(a.at) > Date.parse(b.at) ? a : b;
  }

  function keepBest(storage, id, event) {
    if (event?.status !== "ok") return;
    const request = storage.get(id);
    request.onsuccess = () => {
      const winner = preferred(request.result, event);
      if (winner.id !== request.result?.id) storage.put(winner, id);
    };
  }

  async function enqueue(event) {
    const db = await database();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(["pending", "preferred"], "readwrite");
      const pending = tx.objectStore("pending"), old = pending.get(event.id);
      let conflict = false;
      old.onsuccess = () => {
        if (!old.result) pending.add(event);
        else if (JSON.stringify(old.result) !== JSON.stringify(event)) { conflict = true; tx.abort(); return; }
        const storage = tx.objectStore("preferred");
        keepBest(storage, key(event), event);
        keepBest(storage, key(event, event.provider), event);
      };
      tx.oncomplete = resolve;
      tx.onabort = () => {
        const error = conflict ? new Error("翻译记录 ID 已用于其他内容。") : tx.error;
        if (conflict) error.name = "OutboxConflict";
        reject(error);
      };
    });
    queueVersion++;
    hasPending = true;
  }

  async function remember(target, ...events) {
    if (!events.some(Boolean)) return;
    const db = await database();
    await new Promise((resolve, reject) => {
      const tx = db.transaction("preferred", "readwrite"), storage = tx.objectStore("preferred");
      keepBest(storage, key(target), events.reduce(preferred, null));
      for (const event of events) {
        if (event) keepBest(storage, key(target, event.provider), event);
      }
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
  }

  function deliver(event) {
    if (sending.has(event.id)) return sending.get(event.id);
    const result = (async () => {
      const reply = await chrome.runtime.sendNativeMessage(nativeHost, {type:"translation-record", event});
      if (reply?.ok) {
        await remember(event, reply.best);
        await store("pending", "readwrite", s => s.delete(event.id));
      }
      return reply;
    })().finally(() => sending.delete(event.id));
    sending.set(event.id, result);
    return result;
  }

  async function drain() {
    const version = queueVersion;
    const cursor = await store("sync", "readonly", s => s.get("cursor"));
    const segments = cursor ? [[cursor, undefined], [undefined, cursor]] : [[undefined, undefined]];
    for (const [begin, end] of segments) {
      let after = begin;
      while (end == null || after !== end) {
        let range;
        if (after != null && end != null) range = IDBKeyRange.bound(after, end, true, false);
        else if (after != null) range = IDBKeyRange.lowerBound(after, true);
        else if (end != null) range = IDBKeyRange.upperBound(end);
        const page = await store("pending", "readonly", s => s.getAll(range, 20));
        if (!page.length) break;
        // Rotate before sending so a suspended worker doesn't restart at the same rejected prefix.
        after = page[page.length - 1].id;
        await store("sync", "readwrite", s => s.put(after, "cursor"));
        for (const event of page) {
          try { await deliver(event); }
          catch { hostOffline = true; return; }
        }
        if (page.length < 20) break;
      }
    }
    const count = await store("pending", "readonly", s => s.count());
    if (version === queueVersion) hasPending = count !== 0;
  }

  function flush() {
    if (!hasPending || syncing || Date.now() < nextRetry) return;
    syncing = drain().catch(() => {}).finally(() => {
      // Retry on interaction; an empty or idle queue does not start a timer.
      nextRetry = hasPending ? Date.now() + 15000 : 0;
      syncing = null;
    });
  }

  function connected() {
    if (hostOffline) { hostOffline = false; nextRetry = 0; }
    flush();
  }

  async function pendingBest(target) {
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["pending", "preferred"]);
      const best = tx.objectStore("preferred").get(key(target));
      let value = null;
      best.onsuccess = () => {
        if (!best.result?.id) return;
        const pending = tx.objectStore("pending").getKey(best.result.id);
        pending.onsuccess = () => { if (pending.result) value = best.result; };
      };
      tx.oncomplete = () => resolve(value);
      tx.onabort = () => reject(tx.error);
    });
  }

  function addSource(sources, event) {
    if (event?.status === "ok" && Object.hasOwn(sources, event.provider)) {
      sources[event.provider] = preferred(sources[event.provider], event);
    }
  }

  async function cachedSources(target) {
    const saved = {model:null, mymemory:null}, unsent = {model:null, mymemory:null};
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["preferred", "pending"]);
      // Older caches contain just the unqualified key.
      for (const provider of [null, "model", "mymemory"]) {
        const request = tx.objectStore("preferred").get(key(target, provider));
        request.onsuccess = () => {
          const event = request.result;
          if (!event?.id) return;
          addSource(saved, event);
          const pending = tx.objectStore("pending").getKey(event.id);
          pending.onsuccess = () => { if (pending.result) addSource(unsent, event); };
        };
      }
      tx.oncomplete = () => resolve({saved, unsent});
      tx.onabort = () => reject(tx.error);
    });
  }

  async function readSources(message) {
    const {target} = message;
    const local = await cachedSources(target).catch(() => null);
    let reply;
    try { reply = await chrome.runtime.sendNativeMessage(nativeHost, message); }
    catch { hostOffline = true; }
    const sources = {model:null, mymemory:null};
    // Use the native archive when available, including any newer unsent event.
    // An older host can supply just the combined winner, so keep its cached peer.
    Object.assign(sources, reply?.ok && reply.sources ? local?.unsent : local?.saved);
    if (reply?.ok) {
      connected();
      addSource(sources, reply.best);
      addSource(sources, reply.sources?.model);
      addSource(sources, reply.sources?.mymemory);
      const records = reply.sources ? [reply.sources.model, reply.sources.mymemory] : [reply.best];
      await remember(target, ...records).catch(() => {});
    }
    return {ok:!!reply?.ok || !!sources.model || !!sources.mymemory,
      cacheOnly:!reply?.ok, best:sources.model || sources.mymemory, sources};
  }

  async function handle(message) {
    const recording = message.type === "translation-record", target = recording ? message.event : message.target;
    if (!target || !/^[\w-]{11}$/.test(target.videoId) || !Number.isSafeInteger(target.startMs) ||
        target.startMs < 0 || !["sentence","selection"].includes(target.scope) ||
        ![target.text,target.cue,target.language].every(t => typeof t === "string" && t.length > 0 && t.length <= 16000) ||
        (recording && (!["model","mymemory"].includes(target.provider) || !["ok","error","cancelled"].includes(target.status) ||
          typeof target.id !== "string" || !target.id || target.id.length > 256 || JSON.stringify(target).length > 210000)))
      return {ok:false, error:"无效的翻译记录。"};
    if (!recording && message.includeSources === true) return readSources(message);
    let queued = false;
    if (recording) {
      // The tab can close while an older native request is blocked.
      try { await enqueue(target); queued = true; }
      catch (error) { if (error?.name === "OutboxConflict") return {ok:false, error:error.message}; }
    }
    const cached = !recording && hasPending ? await pendingBest(target).catch(() => null) : null;
    let reply;
    try {
      reply = recording && queued ? await deliver(target) : await chrome.runtime.sendNativeMessage(nativeHost, message);
    } catch { hostOffline = true; }
    if (reply?.ok) {
      connected();
      // The native read can race a background delivery of the newer local result.
      if (cached && preferred(cached, reply.best) === cached) return {...reply, best:cached, cacheOnly:true};
      if (!recording || !queued) await remember(target, reply.best).catch(() => {});
      return reply;
    }
    const previous = await store("preferred", "readonly", s => s.get(key(target))).catch(() => null);
    const best = preferred(previous, recording ? target : null);
    return {ok:queued || !!best, cacheOnly:true, queued, best};
  }

  // MV3 workers may wake for a different subtitle action, or when Chrome starts.
  chrome.runtime.onStartup?.addListener(flush);
  flush();
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (!fromYouTube(sender)) return;
    if (!["translation-read","translation-record"].includes(message?.type)) { flush(); return; }
    handle(message).then(respond, () => respond({ok:false, error:"读取本机翻译记录失败。"}));
    return true;
  });
})();
