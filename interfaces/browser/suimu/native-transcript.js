/* Read the same transcript the current video's "Show transcript" control offers. */
(() => {
  "use strict";

  function* objects(value) {
    if (!value || typeof value !== "object") return;
    yield value;
    for (const child of Object.values(value)) yield* objects(child);
  }

  function findRequest(page) {
    let classic;
    for (const entry of objects([page.engagementPanels, page.contents])) {
      const command = entry.updateEngagementPanelContentCommand;
      const panelId = command?.contentSourcePanelIdentifier?.tag;
      const params = command?.globalConfiguration?.params;
      if (panelId === "PAmodern_transcript_view" && typeof params === "string" && params) {
        return { path: "/youtubei/v1/get_panel", body: { panelId, params } };
      }
      const path = entry.commandMetadata?.webCommandMetadata?.apiUrl;
      if (path === "/youtubei/v1/get_transcript" && entry.getTranscriptEndpoint?.params) {
        classic = { path, body: { params: entry.getTranscriptEndpoint.params } };
      }
    }
    return classic;
  }

  function modernCues(data, videoId) {
    const list = data.content?.engagementPanelSectionListRenderer?.content?.sectionListRenderer;
    if (!list?.contents) return [];
    const mutations = data.frameworkUpdates?.entityBatchUpdate?.mutations || [];
    const sections = new Map();
    for (const mutation of mutations) {
      const timings = mutation.payload?.timedMarkersListSyncEntity?.timedListData;
      for (const section of timings?.sections || []) {
        sections.set(section.sectionId, section.timedSyncDataList);
      }
    }
    const cues = [];
    for (const entry of list.contents) {
      const section = entry.itemSectionRenderer;
      if (!section) continue;
      const times = sections.get(section.sectionIdentifier) || [];
      for (const child of section.contents || []) {
        const row = child.macroMarkersPanelItemViewModel;
        const item = row?.item?.timelineItemViewModel;
        const segment = item?.contentItems?.find(part => part.transcriptSegmentViewModel)?.transcriptSegmentViewModel;
        if (!segment?.simpleText) continue;
        const watch = row.onTap?.innertubeCommand?.watchEndpoint;
        if (watch?.videoId && watch.videoId !== videoId) continue;
        const time = times[row.index];
        const start = time?.videoTimeMs != null ? Number(time.videoTimeMs) / 1000 : Number(watch?.startTimeSeconds);
        const end = Number(time?.endTimeMs) / 1000;
        if (Number.isFinite(start) && start >= 0) cues.push({ start, end, text: segment.simpleText });
      }
    }
    return cues;
  }

  function classicCues(data) {
    const cues = [];
    for (const entry of objects(data.actions || data)) {
      const segment = entry.transcriptSegmentRenderer;
      if (!segment) continue;
      const text = segment.snippet?.simpleText || segment.snippet?.runs?.map(run => run.text).join("");
      const start = Number(segment.startMs) / 1000;
      const end = Number(segment.endMs) / 1000;
      if (text && Number.isFinite(start) && start >= 0) cues.push({ start, end, text });
    }
    return cues;
  }

  function stillWatching(videoId) {
    return location.pathname === "/watch" && new URLSearchParams(location.search).get("v") === videoId;
  }

  async function load(videoId) {
    if (!stillWatching(videoId)) return null;
    const watch = document.querySelector("ytd-watch-flexy");
    const page = [watch?.data, globalThis.ytInitialData].find(data =>
      data?.currentVideoEndpoint?.watchEndpoint?.videoId === videoId);
    const context = globalThis.ytcfg?.get?.("INNERTUBE_CONTEXT");
    if (!page || !context?.client) return null;
    const request = findRequest(page);
    if (!request) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6500);
    try {
      const response = await fetch(request.path + "?prettyPrint=false", {
        method: "POST",
        credentials: "same-origin",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ context, ...request.body }),
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const data = await response.json();
      if (!stillWatching(videoId)) return null;
      const cues = request.body.panelId ? modernCues(data, videoId) : classicCues(data);
      if (!cues.length) return null;
      cues.sort((a, b) => a.start - b.start);
      for (let i = 0; i < cues.length; i++) {
        const cue = cues[i];
        if (!(cue.end > cue.start)) cue.end = cues[i + 1]?.start ?? cue.start + 4;
      }
      // Modern transcripts don't always name a language. Let the caller label those generically.
      // The player can return one page of an unusually long transcript.
      const panelContents = request.body.panelId
        ? data.content?.engagementPanelSectionListRenderer?.content : data.actions || data;
      for (const entry of objects(panelContents)) {
        if (entry.continuationItemRenderer || entry.nextContinuationData || entry.continuationCommand?.token) {
          return {cues, complete:false};
        }
      }
      return {cues, complete:true};
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  globalThis.YTLyricsNativeTranscript = { load };
})();
