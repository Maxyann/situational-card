(() => {
  const {makeCardActions, setFace, answers} = window.cardPractice;
  const dialog = document.getElementById("vocabulary-card");
  const back = node("section");
  back.className = "word-practice-back";
  back.hidden = true;
  dialog.append(back);

  const icons = {
    play: '<path d="m7 4.5 13 7.5-13 7.5z"/>',
    pause: '<path d="M8.5 5v14m7-14v14"/>',
    shuffle: '<path d="M20 9a8.3 8.3 0 0 0-14-3L3.3 9m0-5v5h5m-4.4 6a8.3 8.3 0 0 0 14.1 3l2.7-3m0 5v-5h-5"/>',
  };

  let displayed, activeScene, isBack = false, clip, speaking, playingButton;

  function setIcon(button, icon) {
    button.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">' + icons[icon] + '</svg>';
  }

  function mediaButton(label, icon) {
    const button = node("button");
    button.type = "button";
    button.className = "word-practice-icon";
    button.title = label;
    button.setAttribute("aria-label", label);
    setIcon(button, icon);
    return button;
  }

  function setPlaying(button) {
    if (playingButton) {
      setIcon(playingButton, "play");
      playingButton.setAttribute("aria-label", playingButton.title);
      playingButton.setAttribute("aria-pressed", "false");
    }
    playingButton = button;
    if (button) {
      setIcon(button, "pause");
      button.setAttribute("aria-label", button.title.replace("Play", "Stop"));
      button.setAttribute("aria-pressed", "true");
    }
  }

  function stopPracticeAudio() {
    if (clip) {
      clip.onended = clip.onerror = null;
      clip.pause();
      clip = null;
    }
    if (speaking) {
      speaking.onend = speaking.onerror = null;
      speaking = null;
      window.speechSynthesis?.cancel();
    }
    setPlaying(null);
  }

  function play(button, url, status, term = "") {
    const stop = playingButton === button;
    stopPracticeAudio();
    if (stop) return;
    status.textContent = "";
    audio.pause();
    contextAudio.pause();
    setPlaying(button);
    function failed() {
      stopPracticeAudio();
      status.textContent = "Audio unavailable. Try again.";
    }
    function speakWord() {
      if (!term || !window.speechSynthesis) return failed();
      const utterance = new SpeechSynthesisUtterance(term);
      utterance.lang = "en-US";
      utterance.onend = stopPracticeAudio;
      utterance.onerror = failed;
      speaking = utterance;
      window.speechSynthesis.speak(utterance);
    }
    if (!url) return speakWord();
    const track = new Audio(url);
    clip = track;
    track.onended = stopPracticeAudio;
    function onTrackError() {
      if (clip !== track) return;
      track.onended = track.onerror = null;
      clip = null;
      speakWord();
    }
    track.onerror = onTrackError;
    track.play().catch(onTrackError);
  }

  function recordedScenes(mark) {
    const term = mark.term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const containsTerm = new RegExp("(?:^|[^\\p{L}\\p{N}'’-])" + term + "(?=$|[^\\p{L}\\p{N}'’-])", "iu");
    const matches = allScenes.filter(scene => {
      if (scene === activeScene || !scene.audio) return false;
      return containsTerm.test(scene.quote) || sceneWords(scene).some(item =>
        item.wordKey === mark.wordKey || (mark.contextKey && item.contextKey === mark.contextKey));
    });
    if (activeScene.audio) matches.unshift(activeScene);
    return matches;
  }

  function renderWord(mark) {
    const status = node("p");
    status.className = "word-practice-status";
    status.setAttribute("role", "status");

    const word = node("span", mark.term);
    word.lang = "en";
    const reveal = node("button");
    reveal.className = "word-practice-answer";
    reveal.type = "button";
    reveal.append(word);
    function showWord(visible) {
      reveal.setAttribute("aria-expanded", String(visible));
      reveal.setAttribute("aria-label", visible ? "Hide word: " + mark.term : "Reveal word");
      word.setAttribute("aria-hidden", String(!visible));
    }
    showWord(false);
    reveal.addEventListener("click", () => showWord(reveal.getAttribute("aria-expanded") === "false"));
    const pronunciation = mediaButton("Play word pronunciation", "play");
    pronunciation.addEventListener("click", () => play(pronunciation, mark.practiceAudio, status, mark.term));
    const heading = node("div");
    heading.className = "word-practice-heading";
    heading.append(pronunciation, reveal);
    const ipa = node("p", mark.practiceIpa || mark.ipa);
    ipa.hidden = !ipa.textContent;
    ipa.className = "word-practice-ipa";
    ipa.lang = "en";

    const scenes = recordedScenes(mark);
    let source = scenes[0] || activeScene;
    const sceneAudio = mediaButton("Play original scene audio", "play");
    const shuffle = mediaButton("Switch to another recorded scene", "shuffle");
    shuffle.disabled = scenes.length < 2;
    if (shuffle.disabled) shuffle.title = source.audio ? "One recorded scene" : "No other recorded scene";
    const thumbnail = node("img");
    thumbnail.alt = "Frame from the recorded scene";
    thumbnail.addEventListener("error", () => { thumbnail.hidden = true; });
    const caption = node("figcaption");
    const quote = node("span");
    quote.className = "word-practice-quote";
    quote.lang = "en";
    const timestamp = node("span");
    timestamp.className = "word-practice-time";
    caption.append(quote, timestamp);
    const figure = node("figure");
    figure.append(thumbnail, caption);
    const sources = node("div");
    sources.className = "word-practice-sources";
    sources.append(sceneAudio, figure, shuffle);
    function showSource() {
      if (source.image) thumbnail.src = source.image;
      else thumbnail.removeAttribute("src");
      thumbnail.hidden = !source.image;
      quote.textContent = source.quote || "";
      timestamp.textContent = formatTime(source.startMs);
      sceneAudio.disabled = !source.audio;
    }
    showSource();
    sceneAudio.addEventListener("click", () => play(sceneAudio, source.audio, status));
    shuffle.addEventListener("click", () => {
      stopPracticeAudio();
      const otherScenes = scenes.filter(scene => scene !== source);
      source = otherScenes[Math.floor(Math.random() * otherScenes.length)];
      status.textContent = "";
      showSource();
    });

    const editor = answers({
      kind: "word", key: mark.wordKey, clearLabel: "清除", saveLabel: "保存", fields: [
        {name: "spelling", label: "拼写单词", multiline: false},
        {name: "meaning", label: "解释词义", multiline: true},
      ],
    });
    back.replaceChildren(heading, ipa, sources, status, editor);
  }

  function showFace(reverse) {
    isBack = reverse;
    stopPracticeAudio();
    resetContextAudio();
    dialog.classList.toggle("word-practice-open", reverse);
    back.hidden = !reverse;
    setFace(flip, reverse);
    if (!reverse) {
      back.replaceChildren();
      return;
    }
    renderWord(activeMark);
    back.scrollTop = 0;
  }

  const {element, flip, setRatingKeys} = makeCardActions("word", () => showFace(!isBack));
  function syncCard() {
    const item = dialog.open ? activeMark : null;
    if (item && displayed === item && activeScene === current()) return;
    if (displayed) showFace(false);
    displayed = item;
    activeScene = item ? current() : null;
    setRatingKeys(item ? ["vocabulary-card:stars:" + item.wordKey] : []);
    if (item) dialog.append(element);
    else element.remove();
  }

  dialog.addEventListener("cardchange", syncCard);
  dialog.addEventListener("close", syncCard);
  syncCard();
  document.addEventListener("visibilitychange", () => { if (document.hidden) stopPracticeAudio(); });
  window.addEventListener("pagehide", stopPracticeAudio);
})();
