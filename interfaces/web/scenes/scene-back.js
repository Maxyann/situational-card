(() => {
  const practice = window.cardPractice;
  const card = document.getElementById("scene-card");
  const caption = card.querySelector(".caption-track");
  const hints = document.getElementById("hints");
  const back = document.createElement("section");
  back.className = "scene-dictation";
  back.setAttribute("aria-label", "Scene dictation");
  back.hidden = true;
  card.append(back);

  const translation = document.createElement("button");
  translation.type = "button";
  translation.className = "dictation-translation";
  const translationText = document.createElement("span");
  translationText.lang = "zh-CN";
  translationText.id = "dictation-translation-text";
  translation.append(translationText);

  const noRecording = node("p", "No original audio for this scene.");
  noRecording.className = "dictation-audio-note";
  noRecording.setAttribute("role", "status");
  const audioOnly = node("button", "Play original audio");
  audioOnly.type = "button";
  audioOnly.className = "dictation-audio";
  audioOnly.addEventListener("click", toggleSound);
  function updateAudioLabel() {
    audioOnly.textContent = audio.paused ? "Play original audio" : "Pause original audio";
  }
  for (const event of ["play", "pause", "ended"]) audio.addEventListener(event, updateAudioLabel);

  function revealTranslation(reveal) {
    translation.setAttribute("aria-expanded", String(reveal));
    translation.setAttribute("aria-label", reveal ? "Hide translation" : "Show translation");
    translationText.setAttribute("aria-hidden", String(!reveal));
    if (reveal) translation.setAttribute("aria-describedby", translationText.id);
    else translation.removeAttribute("aria-describedby");
  }
  translation.setAttribute("aria-controls", translationText.id);
  translation.addEventListener("click", () => {
    revealTranslation(translation.getAttribute("aria-expanded") !== "true");
  });

  let backVisible = false;
  let editorSceneId;
  function refreshBack() {
    const scene = deck?.scenes[index];
    if (!backVisible || !scene || scene.id === editorSceneId) return;
    editorSceneId = scene.id;
    revealTranslation(false);
    translation.hidden = !scene.translation;
    translationText.textContent = scene.translation || "";
    noRecording.hidden = Boolean(scene.audio);
    audioOnly.hidden = Boolean(scene.image || !scene.audio);
    updateAudioLabel();
    back.replaceChildren(noRecording, audioOnly, translation, practice.answers({
      kind: "scene",
      key: scene.id,
      fields: [{name: "dictation", label: "Dictation", multiline: true}],
    }));
    back.scrollTop = 0;
  }

  const {element, flip, setRatingKeys} = practice.makeCardActions("scene", () => {
    if (!deck?.scenes[index]) return;
    backVisible = !backVisible;
    caption.hidden = backVisible;
    hints.hidden = backVisible;
    back.hidden = !backVisible;
    practice.setFace(flip, backVisible);
    if (backVisible) {
      refreshBack();
      revealTranslation(false);
      back.scrollTop = 0;
    }
  });
  card.append(element);
  function refreshScene() {
    const scene = deck?.scenes[index];
    const ids = scene ? [scene.id, ...(scene.aliases || [])] : [];
    setRatingKeys(ids.map(id => "scene-card:stars:" + scene.videoId + ":" + id));
    refreshBack();
  }
  card.addEventListener("scenechange", refreshScene);
  refreshScene();
})();
