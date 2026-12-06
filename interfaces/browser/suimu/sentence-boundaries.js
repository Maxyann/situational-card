(() => {
  "use strict";

  // Auto captions can run for minutes without punctuation. Limit any one lookup
  // to nearby speech even when a transcript uses the next cue start as its end.
  const radius = 3;
  const pause = 1.25;
  const soundOnly = /^\s*(?:\[[^\]]+\]|\([^()]+\)|[♪♫]+)\s*$/u;
  const speakerTurn = /^\s*(?:>>|»»|[-–—]\s|[A-Z][A-Z ]{1,25}:\s)/u;
  const sentenceStarter = /^(?:I|We|You|They|He|She|It|The|This|That|Then|But|So|Now|Next)\b/u;

  function continuous(a, b) {
    return a?.text && b?.text && b.start >= a.start && b.start - a.start <= 12 &&
      b.start - a.end <= pause && !speakerTurn.test(b.text) &&
      !soundOnly.test(a.text) && !soundOnly.test(b.text);
  }

  function continuation(left, right) {
    return /[,，:：–—-]$|\b(?:the|a|an|to|for|with|from|of|by|in|and|but|or|that|because|which|while|if|than|into|off)$/iu.test(left.trimEnd()) ||
      /^(?:of|which|that|because|than|with|from|into|to|and|while|whose|who)\b/u.test(right.trimStart());
  }

  function endsSentence(text, match) {
    const marks = match[0];
    if (/^[。！？!?؟]/u.test(marks)) return true;
    const after = text.slice(match.index + marks.length);
    if (!after) return true;
    if (!/^\s/u.test(after)) return false; // decimals, initials in an acronym, domains
    const next = after.trimStart();
    if (/^(?:\.{2,}|…)/u.test(marks)) return !/^\p{Ll}/u.test(next);
    const before = text.slice(0, match.index + 1);
    if (/\b(?:Mr|Mrs|Ms|Dr|Prof|St|Mt|No|e\.g|i\.e)\.$/iu.test(before)) return false;
    if (/\b(?:[a-z]\.){2,}$/iu.test(before)) {
      return sentenceStarter.test(next);
    }
    return !/\b[A-Z]\.$/u.test(before) || !/^\p{Lu}/u.test(next) || sentenceStarter.test(next);
  }

  function sentences(text) {
    const spans = [];
    let from = 0;
    function add(until, terminated) {
      const raw = text.slice(from, until);
      const trimmed = raw.trim();
      if (trimmed) {
        const start = from + raw.length - raw.trimStart().length;
        spans.push({start, end:start + trimmed.length, terminated});
      }
    }
    for (const match of text.matchAll(/>>|»»|[.!?…؟。！？]+["'’”»）)\]]*/gu)) {
      const end = match.index + match[0].length;
      if (match[0] === ">>" || match[0] === "»»") add(match.index, true);
      else if (endsSentence(text, match)) add(end, true);
      else continue;
      from = end;
    }
    add(text.length, false);
    return spans;
  }

  function isCompleteSelection(source, selected) {
    // The same short fragment can fill an entire cue in rolling captions. Require
    // a sentence boundary in the original even if the drag omitted punctuation.
    const normalize = text => text.trim().toLowerCase().replace(/[.!?…؟。！？”"’）)\]]+$/u, "").trimEnd();
    const term = normalize(selected);
    return Boolean(term) && sentences(source).some(span =>
      span.terminated && normalize(source.slice(span.start, span.end)) === term);
  }

  function timings(cue) {
    return (cue.timings || []).filter(point => Number.isInteger(point.offset) && point.offset >= 0 &&
      point.offset <= cue.text.length && Number.isFinite(point.time) &&
      point.time >= cue.start && point.time <= cue.end);
  }

  function forCue(rows, clickedIndex, currentTime, focusOffset) {
    const cue = rows?.[clickedIndex];
    if (!Number.isInteger(clickedIndex) || !cue?.text?.trim()) return null;
    let first = clickedIndex, last = clickedIndex;
    while (clickedIndex - first < radius && continuous(rows[first - 1], rows[first]) &&
      cue.start - rows[first - 1].start <= 20) first--;
    while (last - clickedIndex < radius && continuous(rows[last], rows[last + 1]) &&
      rows[last + 1].start - cue.start <= 20) last++;

    let text = "";
    const pieces = [];
    for (let index = first; index <= last; index++) {
      if (pieces.length) text += " ";
      pieces.push({index, offset:text.length});
      text += rows[index].text;
    }
    const clicked = pieces[clickedIndex - first];
    let offset = focusOffset;
    if (!Number.isInteger(offset)) {
      offset = 0;
      if (currentTime >= cue.start && currentTime < cue.end) {
        for (const point of timings(cue)) {
          if (point.time <= currentTime) offset = point.offset;
        }
      }
    }
    offset = Math.max(0, Math.min(cue.text.length - 1, offset));
    // JSON3 often starts a segment with the space before its spoken word.
    while (offset < cue.text.length - 1 && /\s/u.test(cue.text[offset])) offset++;
    while (offset > 0 && /\s/u.test(cue.text[offset])) offset--;
    const target = clicked.offset + offset;
    const span = sentences(text).find(part => part.end > target && part.start < clicked.offset + cue.text.length);
    if (!span) return null;

    let {start, end} = span;
    const adjacentBefore = rows[clickedIndex - 1], adjacentAfter = rows[clickedIndex + 1];
    const stopAtEnd = /[.!?…؟。！？]["'’”»）)\]]*\s*$/u;
    const openLeft = start === 0 && continuous(rows[first - 1], rows[first]) && !stopAtEnd.test(rows[first - 1].text);
    const openRight = !span.terminated && end === text.length && continuous(rows[last], rows[last + 1]);
    const unpunctuated = !span.terminated && !/[.!?…؟。！？]/u.test(text.slice(0, start));
    if (openLeft || unpunctuated) {
      const includePrevious = first < clickedIndex && continuation(adjacentBefore.text, cue.text);
      const head = includePrevious ? pieces[clickedIndex - first - 1] : clicked;
      start = Math.max(start, head.offset);
    }
    if (openRight || unpunctuated) {
      const includeNext = last > clickedIndex && continuation(cue.text, adjacentAfter.text);
      const tail = includeNext ? pieces[clickedIndex - first + 1] : clicked;
      end = Math.min(end, tail.offset + rows[tail.index].text.length);
    }

    const head = pieces.find(piece => piece.offset + rows[piece.index].text.length > start);
    const tail = pieces.findLast(piece => piece.offset < end);
    if (!head || !tail) return null;
    const firstCue = rows[head.index], lastCue = rows[tail.index];
    const startOffset = start - head.offset, endOffset = end - tail.offset;
    const from = timings(firstCue).findLast(point => point.offset <= startOffset)?.time ?? firstCue.start;
    const until = timings(lastCue).find(point => point.offset >= endOffset)?.time ?? lastCue.end;
    return {index:head.index, endIndex:tail.index, startOffset, endOffset, text:text.slice(start, end),
      start:from, end:until > from ? until : lastCue.end};
  }

  // Visible CC and multi-row selections can express their offset from the
  // start of several joined rows. Locate the actual word before choosing its sentence.
  function forSelection(rows, first, last, quote, offset, term) {
    const source = quote.toLowerCase(), needle = term.toLowerCase();
    if (!needle) return null;
    if (!Number.isInteger(offset) || offset < 0 || source.slice(offset, offset + needle.length) !== needle) {
      offset = source.indexOf(needle);
      if (offset < 0 || offset !== source.lastIndexOf(needle)) return null;
    }
    let row = first;
    while (row < last && offset > rows[row].text.length) {
      offset -= rows[row].text.length + 1;
      row++;
    }
    const sentence = forCue(rows, row, undefined, offset);
    if (!sentence) return null;
    const preceding = rows.slice(sentence.index, row).reduce((size, cue) => size + cue.text.length + 1, 0);
    const within = preceding + offset - sentence.startOffset;
    return within >= 0 && sentence.text.slice(within, within + needle.length).toLowerCase() === needle ? sentence : null;
  }

  globalThis.YTLyricsSentences = Object.freeze({forCue, forSelection, sentences, isCompleteSelection});
})();
