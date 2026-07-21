import puppeteer from "puppeteer-core";

const browser = await puppeteer.launch({
  executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  headless: true,
  args: ["--no-sandbox", "--disable-gpu", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
});

try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => {
    if (message.type() === "error" && !message.text().startsWith("INFO: Created TensorFlow Lite")) errors.push(message.text());
  });
  await page.setViewport({ width: 1440, height: 1100, deviceScaleFactor: 1 });
  await page.goto(process.env.NOIMA_TEST_URL || "http://127.0.0.1:5000/", { waitUntil: "networkidle0" });
  await page.select("#targetLanguage", "ssr");
  await page.select("#sourceLanguage", "it");
  const independentTarget = await page.$eval("#targetLanguage", element => element.value);
  await page.select("#sourceLanguage", "de");
  await page.select("#targetLanguage", "sgg");
  await page.click("#translateButton");
  await page.waitForFunction(() => !document.querySelector("#signerState").hidden, { timeout: 30_000 });
  await page.waitForSelector("#signerCanvas canvas");
  const desktop = await page.evaluate(() => ({
    glosses: document.querySelectorAll(".gloss-token").length,
    canvasWidth: document.querySelector("#signerCanvas canvas").width,
    duration: document.querySelector("#durationTime").textContent,
    panelHeight: Math.round(document.querySelector(".input-panel").getBoundingClientRect().height),
    skeletonOnly: document.querySelector("#signerCanvas").ariaLabel === "Animated source pose skeleton" && document.querySelectorAll(".options-group .control-button").length === 2,
    lexiconBadge: document.querySelector("#renditionBadgeText").textContent.trim(),
    editButtonRemoved: !document.querySelector("#editButton"),
    translateAvailable: !document.querySelector("#translateButton").hidden,
    recordAvailable: !document.querySelector("#tryButton").hidden && !document.querySelector("#lessonPracticeCta").hidden,
    textEditable: !document.querySelector("#composeState").hidden && !document.querySelector("#sourceText").disabled,
  }));
  await page.screenshot({ path: "app-translated.png", fullPage: true });
  await page.click("#playButton");
  await new Promise(resolve => setTimeout(resolve, 1200));
  await page.click("#playButton");
  await page.screenshot({ path: "app-motion.png", fullPage: true });
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
  await new Promise(resolve => setTimeout(resolve, 300));
  const mobileColumns = await page.evaluate(() => getComputedStyle(document.querySelector(".workspace-grid")).gridTemplateColumns.split(" ").length);
  await page.screenshot({ path: "app-mobile.png", fullPage: true });
  await page.setViewport({ width: 1440, height: 1100, deviceScaleFactor: 1 });
  await new Promise(resolve => setTimeout(resolve, 350));
  const restoredPanelHeight = await page.$eval(".input-panel", panel => Math.round(panel.getBoundingClientRect().height));
  await page.click("#tryButton");
  await page.waitForFunction(() => !document.querySelector("#practiceState").hidden);
  await page.waitForFunction(() => document.querySelector("#detectorStatus").classList.contains("ready"), { timeout: 60_000 });
  const practiceButton = await page.$eval("#recordButton", element => element.textContent.trim());
  await page.screenshot({ path: "app-practice.png", fullPage: true });
  await page.$eval("#recordButton", button => { button.disabled = false; button.click(); });
  await page.waitForFunction(() => document.querySelector("#recordButton").textContent.trim() === "Stop recording", { timeout: 6_000 });
  await new Promise(resolve => setTimeout(resolve, 900));
  await page.$eval("#recordButton", button => button.click());
  await page.waitForFunction(() => !document.querySelector("#reviewVideo").hidden && document.querySelector("#reviewVideo").readyState >= 1, { timeout: 10_000 });
  const reviewTransform = await page.$eval("#reviewVideo", video => getComputedStyle(video).transform);
  await page.waitForFunction(() => !document.querySelector("#useClipButton").disabled, { timeout: 5_000 });
  const reviewLoop = await page.evaluate(async () => {
    const video=document.querySelector("#reviewVideo"),start=document.querySelector("#trimStart"),end=document.querySelector("#trimEnd"),button=document.querySelector("#reviewLoopButton");
    start.value=20;end.value=30;start.dispatchEvent(new Event("input",{bubbles:true}));end.dispatchEvent(new Event("input",{bubbles:true}));button.click();
    await video.play();video.currentTime=video.duration*.61;await new Promise(resolve=>video.addEventListener("seeked",resolve,{once:true}));video.dispatchEvent(new Event("timeupdate"));
    return {pressed:button.getAttribute("aria-pressed"),position:video.currentTime/video.duration};
  });
  await page.click("#useClipButton");
  await page.waitForFunction(() => !document.querySelector("#resultsSection").hidden, { timeout: 5_000 });
  const clipAccepted = await page.evaluate(() => document.querySelector("#useClipButton").hidden && !document.querySelector("#syncButton").hidden && !document.querySelector("#retakeButton").hidden);
  await page.$eval("#retakeButton", button => button.click());
  await page.waitForFunction(() => document.querySelector("#cameraPreview").srcObject?.getVideoTracks()?.[0]?.readyState === "live", { timeout: 15_000 });
  const retakeCamera = await page.$eval("#cameraPreview", video => video.srcObject?.getVideoTracks()?.[0]?.readyState);
  await page.$eval("#closePractice", button => button.click());
  await page.waitForFunction(() => !document.querySelector("#composeState").hidden);
  const resetState = await page.evaluate(() => ({
    consent: document.querySelector("#consentCheck").checked,
    timer: document.querySelector("#recordTimer").textContent,
    reviewHidden: document.querySelector("#reviewVideo").hidden,
    resultsHidden: document.querySelector("#resultsSection").hidden,
    countdownHidden: document.querySelector("#countdownOverlay").hidden,
    reviewLoopOff: document.querySelector("#reviewLoopButton").getAttribute("aria-pressed") === "false",
    uploadRemoved: !document.querySelector("#uploadButton"),
  }));
  const motionDiagnostics = await page.evaluate(async () => {
    const { referenceFeatureSequence, assessWithDtw, isOkGesture, trailingHandsTrim } = await import("/static/js/vision.js");
    const motion = { duration: 1, keyframes: [
      { t: 0, sign: 0, hands: { left: [-.38,1.3,.1], right: [.38,1.3,.1] }, finger: .2 },
      { t: 1, sign: 0, hands: { left: [-.2,1.55,.2], right: [.2,1.55,.2] }, finger: .7 },
    ] };
    const rawHand=(wristX,wristY)=>Array.from({length:21},(_,index)=>[wristX+(index%4)*.02,wristY-Math.floor(index/4)*.04,index*.002]);
    const rawMotion={duration:1,keyframes:[0,1].map(t=>({
      t,sign:0,hands:{left:[-.1,1.2,0],right:[.1,1.2,0]},finger:0,
      raw_pose:{
        body:{left_shoulder:[-.5,1.5,0],right_shoulder:[.5,1.5,0],left_elbow:[-.5,1,0],right_elbow:[.5,1,0],left_wrist:[-.5,.5,0],right_wrist:[.5,.5,0],head:[0,2,0]},
        hands:{left:rawHand(-.5,.5),right:rawHand(.5,.5)},
      },
    }))};
    const rawFeatures=referenceFeatureSequence(rawMotion);
    const hand=Array.from({length:21},()=>({x:0,y:.5,z:0}));
    hand[0]={x:0,y:1,z:0};hand[9]={x:0,y:.6,z:0};hand[4]={x:-.05,y:.2,z:0};hand[8]={x:.05,y:.2,z:0};
    hand[10]={x:0,y:.5,z:0};hand[12]={x:0,y:0,z:0};hand[14]={x:.1,y:.5,z:0};hand[16]={x:.1,y:.05,z:0};hand[18]={x:.2,y:.55,z:0};hand[20]={x:.2,y:.15,z:0};
    const trim=trailingHandsTrim([{timestamp:0,visibleHandCount:2},{timestamp:2000,visibleHandCount:0},{timestamp:3000,visibleHandCount:2},{timestamp:7600,visibleHandCount:2},{timestamp:8200,visibleHandCount:0},{timestamp:9000,visibleHandCount:0}],10);
    const oneHandAtEnd=trailingHandsTrim([{timestamp:0,visibleHandCount:2},{timestamp:7600,visibleHandCount:2},{timestamp:8200,visibleHandCount:1},{timestamp:9000,visibleHandCount:1}],10);
    return {
      dtwSelfScore:assessWithDtw(motion, referenceFeatureSequence(motion), 1).score,
      rawDtwSelfScore:assessWithDtw(rawMotion,rawFeatures,1).score,
      rawPoseUsed:Math.abs(rawFeatures[0].values[7]-.5)<.0001&&Math.abs(rawFeatures[0].values[13]-1)<.0001,
      okGesture:isOkGesture(hand),trimEnd:Math.round(trim.end),oneHandEnd:Math.round(oneHandAtEnd.end),
    };
  });
  if (errors.length) throw new Error(`Browser errors: ${errors.join(" | ")}`);
  const resetPassed = !resetState.consent && resetState.timer === "0:00" && resetState.reviewHidden && resetState.resultsHidden && resetState.countdownHidden && resetState.reviewLoopOff && resetState.uploadRemoved;
  if (independentTarget !== "ssr" || desktop.lexiconBadge !== "SignSuisse pose rendition" || !desktop.skeletonOnly || !desktop.glosses || !desktop.canvasWidth || !desktop.editButtonRemoved || !desktop.translateAvailable || !desktop.recordAvailable || !desktop.textEditable || mobileColumns !== 1 || restoredPanelHeight !== desktop.panelHeight || practiceButton !== "Start recording" || reviewTransform !== "none" || reviewLoop.pressed !== "true" || reviewLoop.position<.19 || reviewLoop.position>.32 || !clipAccepted || retakeCamera !== "live" || !resetPassed || motionDiagnostics.dtwSelfScore !== 100 || motionDiagnostics.rawDtwSelfScore !== 100 || !motionDiagnostics.rawPoseUsed || !motionDiagnostics.okGesture || motionDiagnostics.trimEnd<75 || motionDiagnostics.trimEnd>80 || motionDiagnostics.oneHandEnd!==100) throw new Error(`Unexpected UI state: ${JSON.stringify({ independentTarget, desktop, mobileColumns, restoredPanelHeight, practiceButton, reviewTransform, reviewLoop, clipAccepted, retakeCamera, resetState, motionDiagnostics })}`);
  console.log(JSON.stringify({ independentTarget, translated: desktop, renderer:"skeleton-only", mobileColumns, restoredPanelHeight, practiceButton, okGesture:"either hand", countdown:"3-2-1", trailingTrim:motionDiagnostics.trimEnd, detector:"MediaPipe ready", reviewTransform, clipAccepted, retakeCamera, resetPassed, dtwSelfScore:motionDiagnostics.dtwSelfScore, browserErrors: errors.length }));
} finally {
  await browser.close();
}
