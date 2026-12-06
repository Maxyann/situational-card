(() => {
  "use strict";

  const cache = new Map();
  const pending = new Map();
  const encoder = new TextEncoder();

  // MyMemory accepts 500 UTF-8 bytes per query, including for non-Latin tracks.
  function chunks(text) {
    const parts = [];
    let part = "", bytes = 0;
    for (const char of text) {
      const size = encoder.encode(char).length;
      while (bytes + size > 500) {
        const cut = Math.max(part.lastIndexOf(" "), part.lastIndexOf("\n"));
        const at = cut > 0 ? cut + 1 : part.length;
        parts.push(part.slice(0, at).trim());
        part = part.slice(at);
        bytes = encoder.encode(part).length;
      }
      part += char;
      bytes += size;
    }
    if (part.trim()) parts.push(part.trim());
    return parts.filter(Boolean);
  }

  async function request(text, language) {
    const url = new URL("https://api.mymemory.translated.net/get");
    url.search = new URLSearchParams({q:text, langpair:language + "|zh-CN"});
    const response = await fetch(url, {
      credentials:"omit", referrerPolicy:"no-referrer", signal:AbortSignal.timeout(12000)
    });
    if (response.status === 429) throw new Error("MyMemory 今日额度已用完，请稍后重试。");
    if (!response.ok) throw new Error("MyMemory 暂时无法连接。");
    const data = await response.json();
    if (data.quotaFinished || Number(data.responseStatus) === 429)
      throw new Error("MyMemory 今日额度已用完，请稍后重试。");
    const result = data.responseData?.translatedText;
    if (Number(data.responseStatus) !== 200 || typeof result !== "string" || !result.trim())
      throw new Error("MyMemory 未能翻译这段字幕。");
    return result.trim();
  }

  async function translate(text, language) {
    if (typeof text !== "string" || !text.trim() || text.length > 3200 ||
        typeof language !== "string" || !/^[a-z]{2,3}(?:-[a-z0-9]{1,8})*$/i.test(language))
      throw new Error("请选择有效的字幕语言及 1 至 3200 个字符。");
    const key = JSON.stringify([language, text]);
    if (cache.has(key)) return {...cache.get(key), cached:true};
    if (!pending.has(key)) {
      const job = (async () => {
        const translated = [];
        const parts = chunks(text.trim());
        for (const chunk of parts) translated.push(await request(chunk, language));
        const value = {translation:translated.join(" "), cached:false,
          request:{q:text, langpair:language + "|zh-CN", chunks:parts, endpoint:"https://api.mymemory.translated.net/get"}};
        if (cache.size >= 200) cache.delete(cache.keys().next().value);
        cache.set(key, value);
        return value;
      })();
      pending.set(key, job.finally(() => pending.delete(key)));
    }
    return pending.get(key);
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.type !== "suimu-online" || !fromYouTube(sender)) return;
    if (message.scope !== "sentence") {
      reply({ok:false, error:"web 翻译仅用于整句字幕。"});
      return;
    }
    translate(message.text, message.language).then(
      result => reply({ok:true, ...result}),
      error => reply({ok:false, error:error.message.startsWith("MyMemory") || error.message.startsWith("请选择")
        ? error.message : "MyMemory 暂时无法连接，请重试。"})
    );
    return true;
  });
})();
