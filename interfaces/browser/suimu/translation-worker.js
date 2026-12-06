const nativeHost = "org.situationalcard.suimu";

importScripts("local-dictionary.js", "online-translation.js", "lookup-history-worker.js");

chrome.action.onClicked.addListener((tab) => {
  if (typeof tab.id === "number") {
    chrome.tabs.sendMessage(tab.id, { type: "yt-lyrics-toggle" }).catch(() => {});
  }
});

function validSubtitleInput(input, translating) {
  const textWithin = (text, max) => typeof text === "string" && text.length <= max;
  const context = list => Array.isArray(list) && list.length <= 2 && list.every(t => textWithin(t, 1000));
  return input?.type === (translating ? "translate" : "explain") && textWithin(input.target, 3200) &&
    input.target.trim() && context(input.before) && context(input.after) &&
    textWithin(input.focus, translating ? 3200 : 500) && (!input.focus || input.target.includes(input.focus)) &&
    (!translating || (textWithin(input.language, 35) && /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/i.test(input.language)));
}

function fromYouTube(sender) {
  return sender?.id === chrome.runtime.id && sender.frameId === 0 &&
    ["https://www.youtube.com", "https://youtube.com"].includes(sender.origin);
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== "yt-lyrics-track-review" || !fromYouTube(sender)) return;
  const {action, videoId, trackId, language, fingerprint, inputHash, count, offset, rows} = message;
  if (typeof videoId !== "string" ||
      !/^[a-zA-Z0-9_-]{11}$/.test(videoId) || !["read", "stage", "run", "enrich"].includes(action)) {
    respond({ok:false, error:"字幕请求无效，请重新载入视频。"});
    return;
  }
  // YouTube switches videos within the document. Chrome may keep its initial
  // address in sender.url while the top-level tab has the current watch URL.
  let url;
  try { url = new URL(sender.tab?.url || sender.url); } catch { /* No usable watch URL. */ }
  if (url?.origin !== sender.origin || url.pathname !== "/watch" || url.searchParams.get("v") !== videoId) {
    respond({ok:false, error:"当前视频已变更，请刷新视频页面后重试。"});
    return;
  }
  const packet = {type:"track-review", action, videoId, trackId, language, fingerprint, inputHash, count, offset};
  if (["run", "enrich"].includes(action) && typeof message.title === "string") {
    packet.title = message.title.trim().slice(0, 512);
  }
  if (action === "stage") {
    packet.rows = rows;
    packet.interactive = message.interactive === true;
  }
  chrome.runtime.sendNativeMessage(nativeHost, packet).then(respond, () => {
    respond({ok:false, error:"未能连接支持整片校对的随幕助手。"});
  });
  return true;
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== "yt-lyrics-contexts" || !fromYouTube(sender)) return;
  fetch(chrome.runtime.getURL("caption-contexts.json")).then(response => response.json())
    .then(respond).catch(() => respond([]));
  return true;
});

function validMark(mark) {
  const fits = (text, limit) => typeof text === "string" && text.length <= limit;
  return mark && /^[\w-]{11}$/.test(mark.videoId) && fits(mark.title, 512) && fits(mark.term, 240) &&
    /\p{Script=Latin}/u.test(mark.term) &&
    (mark.dictionaryGloss === undefined || fits(mark.dictionaryGloss, 3000)) &&
    (mark.dictionaryHeadword === undefined || fits(mark.dictionaryHeadword, 240)) &&
    (mark.reviewedGloss === undefined || fits(mark.reviewedGloss, 3000)) &&
    (mark.onlineGloss === undefined || fits(mark.onlineGloss, 3000)) &&
    (mark.contextGloss === undefined || fits(mark.contextGloss, 3000)) &&
    (mark.contextGlossSource === undefined || ["curated", "lesson", "translation"].includes(mark.contextGlossSource)) &&
    fits(mark.cue, 16000) && mark.cue.trim() && fits(mark.language, 80) &&
    Number.isSafeInteger(mark.startMs) && mark.startMs >= 0 &&
    (mark.endMs == null || (Number.isSafeInteger(mark.endMs) && mark.endMs > mark.startMs)) &&
    ["cue", "observed"].includes(mark.precision);
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== "yt-lyrics-mark" || !fromYouTube(sender)) return;
  if (!validMark(message.mark)) {
    respond({ok:false, error:"缺少有效的字幕或时间点，请重新划选。"});
    return;
  }
  const {term, dictionaryGloss, dictionaryHeadword, reviewedGloss, onlineGloss, contextGloss,
    contextGlossSource, videoId, title, startMs, endMs, cue, language, precision} = message.mark;
  const packet = {
    type:"mark", term, videoId, title, startMs, endMs, cue, language, precision,
    ...(dictionaryGloss ? {dictionaryGloss, dictionaryHeadword} : {}),
    ...(reviewedGloss ? {reviewedGloss} : {}), ...(onlineGloss ? {onlineGloss} : {}),
    ...(message.mark.existingOnly === true ? {existingOnly:true} : {}),
    ...(contextGloss ? {contextGloss, contextGlossSource:contextGlossSource || "curated"} : {})
  };
  const frame = message.mark.frame;
  const window = message.mark.captionWindow;
  if (Array.isArray(window) && window.length > 0 && window.length <= 13 && window.every(row =>
      Number.isSafeInteger(row?.startMs) && row.startMs >= 0 && Number.isSafeInteger(row.endMs) &&
      row.endMs > row.startMs && typeof row.text === "string" && row.text.length > 0 && row.text.length <= 1500)) {
    packet.captionWindow = window.map(({startMs, endMs, text}) => ({startMs, endMs, text}));
  }
  if (frame?.mime === "image/jpeg" && typeof frame.data === "string" && frame.data.length <= 96_000 &&
      frame.data.length % 4 === 0 && /^[a-zA-Z0-9+/]+={0,2}$/.test(frame.data) &&
      Number.isSafeInteger(frame.atMs) && frame.atMs >= startMs &&
      (endMs == null ? precision === "observed" && frame.atMs - startMs <= 1000 : frame.atMs < endMs)) {
    packet.frame = {mime:frame.mime, data:frame.data, atMs:frame.atMs};
    // Leave enough room for long captions encoded as UTF-8.
    if (new TextEncoder().encode(JSON.stringify(packet)).length > 230 * 1024) delete packet.frame;
  }
  if (packet.existingOnly && !packet.frame) {
    respond({ok:false, frameStatus:"pending"});
    return;
  }
  chrome.runtime.sendNativeMessage(nativeHost, packet).then(result => respond(result), () => respond({
    ok:false, error:"未能连接 Mac 上的词库助手，请按扩展 README 的说明更新助手再试。"
  }));
  return true;
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== "yt-lyrics-saved-caption-terms" || !fromYouTube(sender)) return;
  const {after} = message;
  if (!Number.isSafeInteger(after) || after < 0) return;
  chrome.runtime.sendNativeMessage(nativeHost, {type:"saved-caption-terms", after})
    .then(respond, () => respond({ok:false}));
  return true;
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== "yt-lyrics-video-marks" || !fromYouTube(sender)) return;
  const {videoId, after} = message;
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId) || !Number.isSafeInteger(after) || after < 0) return;
  chrome.runtime.sendNativeMessage(nativeHost, {type:"video-marks", videoId, after,
    ...(message.includeFrames === true ? {includeFrames:true} : {})})
    .then(respond, () => respond({ok:false}));
  return true;
});

chrome.runtime.onConnect.addListener(client => {
  const translating = client.name === "suimu-translation";
  if ((!translating && client.name !== "suimu-lesson") || !fromYouTube(client.sender)) {
    client.disconnect();
    return;
  }
  const action = translating ? "翻译" : "讲解";

  let host = null;
  let finished = false;
  let timeout;
  function release() {
    finished = true;
    clearTimeout(timeout);
    if (host) host.disconnect();
    host = null;
  }
  function reply(message) {
    if (finished) return;
    try { client.postMessage(message); } finally { release(); }
  }
  client.onDisconnect.addListener(release);
  client.onMessage.addListener(input => {
    if (host || finished) return;
    if (!validSubtitleInput(input, translating)) {
      reply({ok:false, error:"这段字幕没有完整载入，请重新选择一句。"});
      return;
    }
    try {
      host = chrome.runtime.connectNative(nativeHost);
      host.onMessage.addListener(result => {
        if (translating && result?.ok && result.source === "model" &&
            typeof result.translation === "string" && result.translation.trim() && result.translation.length <= 20000) {
          reply({ok:true, translation:result.translation.trim(), source:"model", model:result.model || null});
        } else if (!translating && result?.ok && result.lesson?.meaning) {
          reply({ok:true, lesson:result.lesson});
        } else reply({ok:false, error:result?.error || `这次没有生成${action}，可以重试。`});
      });
      host.onDisconnect.addListener(() => {
        const reason = chrome.runtime.lastError?.message || "";
        const setup = /not found|forbidden|not allowed/i.test(reason);
        reply({ok:false, error:setup ? "Chrome 未连接到字幕助手。请按扩展 README 安装助手，再点重试。" : `${action}助手的连接已中断，可以重试。`});
      });
      timeout = setTimeout(() => reply({ok:false, error:`本次${action}等待时间较长，请重试。`}), 120000);
      const {before, target, after, focus} = input;
      host.postMessage({type:input.type, before, target, after, focus, ...(translating ? {language:input.language} : {})});
    } catch {
      reply({ok:false,error:`${action}助手未能启动，请重新加载扩展后再试。`});
    }
  });
});
