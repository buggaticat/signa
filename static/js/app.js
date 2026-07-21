import * as THREE from "/static/vendor/three.module.min.js";
import { VisionReadiness, assessWithDtw, trailingHandsTrim } from "/static/js/vision.js";

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const EXAMPLES = {
  de: [["Guten Morgen", "Guten Morgen"], ["Danke", "Danke"], ["Wie geht es dir?", "Wie geht es dir?"]],
  fr: [["Bonjour", "Bonjour"], ["Merci", "Merci"], ["Comment ça va ?", "Comment ça va ?"]],
  it: [["Buongiorno", "Buongiorno"], ["Grazie", "Grazie"], ["Come stai?", "Come stai?"]],
};
const SPEEDS = { ".25×": .25, ".5×": .5, ".75×": .75, "1×": 1, "1.25×": 1.25, "1.5×": 1.5 };

const state = {
  result: null,
  currentTime: 0,
  playing: false,
  speed: 1,
  loop: false,
  loopStart: 0,
  loopEnd: 1,
  lastFrame: performance.now(),
  stream: null,
  recorder: null,
  chunks: [],
  clip: null,
  clipUrl: null,
  clipDuration: 0,
  recordStarted: 0,
  recordInterval: null,
  cameraReady: false,
  lightReady: false,
  shouldersReady: false,
  handsReady: false,
  framingReady: false,
  readyFrames: 0,
  visionActive: false,
  lastVisionRun: 0,
  learnerFeatures: [],
  clipFeatures: [],
  qualitySamples: [],
  practicePhase: "idle",
  practiceGeneration: 0,
  countdownInterval: null,
  okGestureFrames: 0,
  accepted: false,
  syncPlaying: false,
  reviewLoop: false,
};

function formatTime(seconds) {
  const safe = Math.max(0, Number(seconds) || 0);
  return `${Math.floor(safe / 60)}:${String(Math.floor(safe % 60)).padStart(2, "0")}`;
}

let toastTimer;
function toast(message, kind = "") {
  const el = $("#toast");
  el.textContent = message;
  el.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.className = "toast", 3300);
}

function show(element, visible = true) { element.hidden = !visible; }

class SignerScene {
  constructor(container) {
    this.container = container;
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(28, 1, .1, 100);
    this.camera.position.set(0, .95, 3.65);
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.prepend(this.renderer.domElement);
    this.poseRoot = new THREE.Group();
    this.scene.add(this.poseRoot);
    this.poseRoot.position.y = -.23;
    this.mirrored = false;
    this.freeRotation = 0;
    this.view = "front";
    this.buildPoseView();
    this.bindInteraction();
    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
  }

  buildPoseView() {
    this.poseGroup=new THREE.Group();this.poseRoot.add(this.poseGroup);
    this.bodyLine=new THREE.LineSegments(new THREE.BufferGeometry(),new THREE.LineBasicMaterial({color:0xd76842,depthTest:false,transparent:true,opacity:1}));
    this.handLine=new THREE.LineSegments(new THREE.BufferGeometry(),new THREE.LineBasicMaterial({color:0x188363,depthTest:false,transparent:true,opacity:1}));
    this.faceLine=new THREE.LineSegments(new THREE.BufferGeometry(),new THREE.LineBasicMaterial({color:0xb86e55,depthTest:false,transparent:true,opacity:.9}));
    this.posePoints=new THREE.Points(new THREE.BufferGeometry(),new THREE.PointsMaterial({color:0x173e35,size:.045,sizeAttenuation:true,depthTest:false}));
    for(const object of [this.bodyLine,this.handLine,this.faceLine,this.posePoints]){object.renderOrder=20;this.poseGroup.add(object);}
  }

  fallbackHand(wrist,side,curl=0) {
    const points=Array.from({length:21},()=>[...wrist]);
    const thumb=[[-.03,-.022,.01],[-.055,-.045,.016],[-.078,-.069,.019],[-.096,-.091,.02]];
    thumb.forEach((offset,index)=>points[index+1]=[wrist[0]+side*offset[0],wrist[1]+offset[1],wrist[2]+offset[2]+curl*.025*index/3]);
    const fingers=[[5,-.036,.172],[9,-.012,.188],[13,.014,.178],[17,.038,.15]];
    for(const [start,xOffset,length] of fingers)for(let joint=0;joint<4;joint++){
      const progress=(joint+1)/4,bend=curl*progress;
      points[start+joint]=[wrist[0]+side*xOffset,wrist[1]-.044-length*progress*(1-.34*bend),wrist[2]+.07*bend];
    }
    return points;
  }

  updatePoseSkeleton(pose) {
    const raw=pose.raw_pose;
    const body=raw?.body||{
      left_shoulder:[.38,1.55,0],right_shoulder:[-.38,1.55,0],left_elbow:pose.elbows?.left||[.52,1.3,0],right_elbow:pose.elbows?.right||[-.52,1.3,0],
      left_wrist:pose.left,right_wrist:pose.right,left_hip:[.24,.48,0],right_hip:[-.24,.48,0],neck:[0,1.68,.01],head:[0,1.86,.02]
    };
    const bodyPairs=[["left_shoulder","right_shoulder"],["left_shoulder","left_elbow"],["left_elbow","left_wrist"],["right_shoulder","right_elbow"],["right_elbow","right_wrist"],["left_shoulder","left_hip"],["right_shoulder","right_hip"],["left_hip","right_hip"],["left_shoulder","neck"],["right_shoulder","neck"],["neck","head"]];
    const bodyPoints=[];bodyPairs.forEach(([a,b])=>bodyPoints.push(new THREE.Vector3(...body[a]),new THREE.Vector3(...body[b])));
    this.bodyLine.geometry.dispose();this.bodyLine.geometry=new THREE.BufferGeometry().setFromPoints(bodyPoints);
    const handConnections=[[0,1],[1,2],[2,3],[3,4],[0,5],[5,6],[6,7],[7,8],[5,9],[9,10],[10,11],[11,12],[9,13],[13,14],[14,15],[15,16],[13,17],[17,18],[18,19],[19,20],[0,17]];
    const handPoints=[],allPoints=[...Object.values(body).map(point=>new THREE.Vector3(...point))];
    for(const name of ["left","right"]){
      const side=name==="left"?1:-1,landmarks=raw?.hands?.[name]||this.fallbackHand(body[`${name}_wrist`],side,pose.finger||0);
      handConnections.forEach(([a,b])=>handPoints.push(new THREE.Vector3(...landmarks[a]),new THREE.Vector3(...landmarks[b])));allPoints.push(...landmarks.map(point=>new THREE.Vector3(...point)));
    }
    this.handLine.geometry.dispose();this.handLine.geometry=new THREE.BufferGeometry().setFromPoints(handPoints);
    const facePoints=[],face=raw?.face||{};
    const faceLoops=[
      ["10","338","297","332","284","251","389","356","454","323","361","288","397","365","379","378","400","377","152","148","176","149","150","136","172","58","132","93","234","127","162","21","54","103","67","109","10"],
      ["33","160","158","133","153","144","33"],["362","385","387","263","373","380","362"],
      ["61","146","91","181","84","17","314","405","321","375","291","308","324","318","402","317","14","87","178","88","95","61"]
    ];
    for(const loop of faceLoops)for(let index=1;index<loop.length;index++){const a=face[loop[index-1]],b=face[loop[index]];if(a&&b)facePoints.push(new THREE.Vector3(...a),new THREE.Vector3(...b));}
    const head=new THREE.Vector3(...(body.head||[0,1.84,.02]));
    for(let index=0;index<28;index++){
      const a=index/28*Math.PI*2,b=(index+1)/28*Math.PI*2;
      facePoints.push(new THREE.Vector3(head.x+Math.cos(a)*.17,head.y+Math.sin(a)*.22,head.z),new THREE.Vector3(head.x+Math.cos(b)*.17,head.y+Math.sin(b)*.22,head.z));
    }
    this.faceLine.geometry.dispose();this.faceLine.geometry=new THREE.BufferGeometry().setFromPoints(facePoints);
    allPoints.push(...Object.values(face).map(point=>new THREE.Vector3(...point)));
    this.posePoints.geometry.dispose();this.posePoints.geometry=new THREE.BufferGeometry().setFromPoints(allPoints);
  }

  applyPose(pose) {
    this.updatePoseSkeleton(pose);
  }

  setMirror(enabled) { this.mirrored = enabled; this.poseRoot.scale.x = enabled ? -1 : 1; }
  setView(view) {
    this.view = view;
    if (view === "front") this.freeRotation = 0;
    if (view === "side") this.freeRotation = -Math.PI/2;
    this.poseRoot.rotation.y = this.freeRotation;
  }

  bindInteraction() {
    let dragging = false, startX = 0, rotation = 0;
    this.renderer.domElement.addEventListener("pointerdown", event => { dragging=true; startX=event.clientX; rotation=this.freeRotation; this.renderer.domElement.setPointerCapture(event.pointerId); });
    this.renderer.domElement.addEventListener("pointermove", event => { if(!dragging) return; this.view="free"; this.freeRotation=rotation+(event.clientX-startX)*.01; this.poseRoot.rotation.y=this.freeRotation; updateViewButtons("free"); });
    this.renderer.domElement.addEventListener("pointerup", () => dragging=false);
    this.renderer.domElement.addEventListener("wheel", event => { event.preventDefault(); this.camera.position.z=THREE.MathUtils.clamp(this.camera.position.z+event.deltaY*.003,3.1,6.2); }, { passive:false });
  }

  resize() {
    const width = this.container.clientWidth, height = this.container.clientHeight;
    if (!width || !height) return;
    this.renderer.setSize(width,height,false); this.camera.aspect=width/height; this.camera.updateProjectionMatrix();
  }
  render() { this.renderer.render(this.scene,this.camera); }
}

const signer = new SignerScene($("#signerCanvas"));
const vision = new VisionReadiness();

function updateExamples(language) {
  $$(".example-chip").forEach((button, index) => {
    button.dataset.lang = language;
    button.dataset.text = EXAMPLES[language][index][1];
    button.textContent = EXAMPLES[language][index][0];
  });
}

function updateSourceLanguage() {
  const source = $("#sourceLanguage").value;
  $("#sourceFlag").textContent = source.toUpperCase();
  updateExamples(source);
}

function languageLabel(code) {
  if (!code) return "an unknown language";
  try { return new Intl.DisplayNames([navigator.language], { type:"language" }).of(code) || code; }
  catch { return code; }
}

$("#sourceLanguage").addEventListener("change", updateSourceLanguage);
$("#sourceText").addEventListener("input", () => {
  const length = $("#sourceText").value.length;
  $("#charCount").textContent = `${length} / 240`;
  $("#charCount").classList.toggle("near-limit", length > 210);
});
$$(".example-chip").forEach(button => button.addEventListener("click", () => {
  $("#sourceText").value=button.dataset.text; $("#sourceText").dispatchEvent(new Event("input")); $("#sourceText").focus();
}));

async function translate() {
  const button = $("#translateButton");
  const text = $("#sourceText").value.trim();
  if (!text) { toast("Enter a short sentence first.", "error"); $("#sourceText").focus(); return; }
  button.disabled = true;
  show($("#emptyState"),false); show($("#signerState"),false); show($("#loadingState"));
  $("#progressBar").style.width = "4%";
  try {
    const response = await fetch("/api/translations", { method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({ text, source:$("#sourceLanguage").value, target:$("#targetLanguage").value }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Translation could not be started.");
    await pollJob(data.job_id);
  } catch (error) {
    show($("#loadingState"),false); show($("#emptyState")); toast(error.message, "error");
  } finally { button.disabled = false; }
}

async function pollJob(jobId) {
  for (let attempt=0; attempt<100; attempt++) {
    const response = await fetch(`/api/jobs/${jobId}`); const job = await response.json();
    if (!response.ok || job.state === "failed") throw new Error(job.error || "Translation failed.");
    $("#loadingStage").textContent=job.stage; $("#progressBar").style.width=`${job.progress}%`;
    if (job.state === "complete") { displayResult(job.result); return; }
    await new Promise(resolve => setTimeout(resolve,250));
  }
  throw new Error("Translation took too long. Please try again.");
}

function displayResult(result) {
  state.result=result; state.currentTime=0; state.playing=false; state.loopEnd=1; state.accepted=false;
  show($("#loadingState"),false); show($("#emptyState"),false); show($("#signerState"));
  show($("#privacyHint"),false); show($("#lessonPracticeCta"));
  $("#durationTime").textContent=formatTime(result.motion.duration);
  const realLexicon=result.pipeline.provider==="signsuisse-pose";
  $("#renditionBadgeText").textContent=realLexicon?"SignSuisse pose rendition":"Procedural fallback";
  const translationInfo=$("#translationInfo"),translation=result.translation;
  if(translation?.provider==="jigsawstack-translate") {
    const detected=languageLabel(translation.detected_language);
    const selected=$("#sourceLanguage").selectedOptions[0].textContent;
    translationInfo.textContent=translation.detected_language
      ? `Detected ${detected}; translated to ${selected} for sign lookup: “${translation.translated_text}”`
      : `Translated to ${selected} with JigsawStack for sign lookup: “${translation.translated_text}”`;
    show(translationInfo);
  } else show(translationInfo,false);
  $("#glosses").innerHTML=result.glosses.map((gloss,index)=>`${index?'<span class="gloss-arrow">›</span>':''}<span class="gloss-token" data-index="${index}">${escapeHtml(gloss)}</span>`).join("");
  const warning=$("#unsupportedWarning");
  if(result.unsupported.length) { warning.textContent=realLexicon?`No ${result.target.toUpperCase()} lexicon entry for: ${result.unsupported.join(", ")}. Matched signs use SignSuisse pose data.`:`No matching ${result.target.toUpperCase()} lexicon pose was found; procedural demonstration motion is shown.`; show(warning); } else show(warning,false);
  setPlayback(false); sampleMotion(0); requestAnimationFrame(()=>signer.resize()); toast("Your proposed rendition is ready.");
}

function escapeHtml(value) { const node=document.createElement("span"); node.textContent=value; return node.innerHTML; }

function sampleMotion(time) {
  if(!state.result) return;
  const frames=state.result.motion.keyframes;
  let rightIndex=frames.findIndex(frame=>frame.t>=time); if(rightIndex<0) rightIndex=frames.length-1;
  const leftIndex=Math.max(0,rightIndex-1), a=frames[leftIndex], b=frames[rightIndex];
  const alpha=a===b?0:THREE.MathUtils.clamp((time-a.t)/(b.t-a.t),0,1);
  const mix=(x,y)=>THREE.MathUtils.lerp(x,y,alpha);
  const mixVector=(first,second)=>first.map((value,index)=>mix(value,second[index]));
  const mixMatrix=(first,second)=>first.map((vector,index)=>mixVector(vector,second[index]));
  const rawPose=a.raw_pose&&b.raw_pose?{
    body:Object.fromEntries(Object.keys(a.raw_pose.body).map(key=>[key,mixVector(a.raw_pose.body[key],b.raw_pose.body[key])])),
    hands:{left:mixMatrix(a.raw_pose.hands.left,b.raw_pose.hands.left),right:mixMatrix(a.raw_pose.hands.right,b.raw_pose.hands.right)},
    face:Object.fromEntries(Object.keys(a.raw_pose.face||{}).filter(key=>b.raw_pose.face?.[key]).map(key=>[key,mixVector(a.raw_pose.face[key],b.raw_pose.face[key])]))
  }:undefined;
  signer.applyPose({
    left:a.hands.left.map((v,i)=>mix(v,b.hands.left[i])), right:a.hands.right.map((v,i)=>mix(v,b.hands.right[i])),
    elbows:a.elbows&&b.elbows?{left:a.elbows.left.map((v,i)=>mix(v,b.elbows.left[i])),right:a.elbows.right.map((v,i)=>mix(v,b.elbows.right[i]))}:undefined,
    raw_pose:rawPose,
    finger:mix(a.finger||0,b.finger||0)
  });
  const duration=state.result.motion.duration;
  $("#timeline").value=Math.round(time/duration*1000); $("#currentTime").textContent=formatTime(time);
  const sign=Math.min(state.result.glosses.length-1,Math.floor(time/(duration/state.result.glosses.length)));
  $$(".gloss-token").forEach((token,index)=>token.classList.toggle("active",index===sign));
}

function animationLoop(now) {
  const dt=Math.min(.05,(now-state.lastFrame)/1000); state.lastFrame=now;
  if(state.playing&&state.result) {
    state.currentTime+=dt*state.speed; const duration=state.result.motion.duration;
    const end=state.loop?state.loopEnd*duration:duration;
    if(state.currentTime>=end) { if(state.loop) state.currentTime=state.loopStart*duration; else { state.currentTime=duration; setPlayback(false); } }
    sampleMotion(state.currentTime);
    if(state.syncPlaying && !$("#reviewVideo").paused && Math.abs($("#reviewVideo").currentTime-state.currentTime)>.18) $("#reviewVideo").currentTime=state.currentTime;
  }
  signer.render(); requestAnimationFrame(animationLoop);
}
requestAnimationFrame(animationLoop);

function setPlayback(playing) {
  state.playing=playing; $("#playButton .play-icon").hidden=playing; $("#playButton .pause-icon").hidden=!playing; $("#playButton").ariaLabel=playing?"Pause":"Play";
}
$("#playButton").addEventListener("click",()=>{ if(!state.result)return; if(state.currentTime>=state.result.motion.duration)state.currentTime=0; setPlayback(!state.playing); });
$("#restartButton").addEventListener("click",()=>{state.currentTime=state.loop?state.loopStart*state.result.motion.duration:0; sampleMotion(state.currentTime);});
$("#stepBack").addEventListener("click",()=>{setPlayback(false);state.currentTime=Math.max(0,state.currentTime-.12);sampleMotion(state.currentTime);});
$("#stepForward").addEventListener("click",()=>{setPlayback(false);state.currentTime=Math.min(state.result.motion.duration,state.currentTime+.12);sampleMotion(state.currentTime);});
$("#timeline").addEventListener("input",event=>{ if(!state.result)return; state.currentTime=event.target.value/1000*state.result.motion.duration;sampleMotion(state.currentTime);if(state.syncPlaying)$("#reviewVideo").currentTime=state.currentTime;});
$("#speedSelect").addEventListener("change",event=>state.speed=SPEEDS[event.target.value]);
$("#loopButton").addEventListener("click",()=>{state.loop=!state.loop;$("#loopButton").setAttribute("aria-pressed",state.loop);show($("#loopControls"),state.loop);});
function updateLoop() {
  let start=+$("#loopStart").value/100,end=+$("#loopEnd").value/100;
  if(start>end-.05){ if(this===$("#loopStart"))start=end-.05;else end=start+.05; }
  state.loopStart=Math.max(0,start);state.loopEnd=Math.min(1,end);
  $("#loopStart").value=state.loopStart*100;$("#loopEnd").value=state.loopEnd*100;
  $("#loopHighlight").style.left=`${state.loopStart*100}%`;$("#loopHighlight").style.right=`${(1-state.loopEnd)*100}%`;
}
$("#loopStart").addEventListener("input",updateLoop);$("#loopEnd").addEventListener("input",updateLoop);
$("#mirrorButton").addEventListener("click",()=>{signer.setMirror(!signer.mirrored);$("#mirrorButton").setAttribute("aria-pressed",signer.mirrored);show($("#mirroredBadge"),signer.mirrored);});
function updateViewButtons(view){$$('[data-view]').forEach(button=>button.classList.toggle("active",button.dataset.view===view));}
$$('[data-view]').forEach(button=>button.addEventListener("click",()=>{signer.setView(button.dataset.view);updateViewButtons(button.dataset.view);}));
document.addEventListener("keydown",event=>{ if(event.code==="Space"&&state.result&&!/TEXTAREA|INPUT|SELECT|BUTTON/.test(document.activeElement.tagName)){event.preventDefault();$("#playButton").click();} });

$("#translateButton").addEventListener("click",translate);
$("#glossHelp").addEventListener("click",()=>toast("Glosses are labels for signs, not the sign language or its grammar."));

async function openPractice() {
  resetPracticeSession(false);
  show($("#composeState"),false); show($("#practiceState")); show($("#composeActions"),false); show($("#practiceActions"));
  state.practicePhase="checking"; await startCamera();
}
$("#tryButton").addEventListener("click",openPractice);
$("#closePractice").addEventListener("click",returnToText);

async function startCamera() {
  const generation=state.practiceGeneration;
  resetReadiness();
  show($("#cameraPreview")); show($("#liveMirrorBadge"));
  show($("#reviewVideo"),false); show($("#cameraPlaceholder"));
  try {
    const stream=await navigator.mediaDevices.getUserMedia({video:{width:{ideal:960},height:{ideal:720},facingMode:"user"},audio:false});
    if(generation!==state.practiceGeneration||state.practicePhase!=="checking"){stream.getTracks().forEach(track=>track.stop());return;}
    state.stream=stream;
    const preview=$("#cameraPreview"); preview.src=""; preview.srcObject=state.stream;
    await preview.play(); show($("#cameraPlaceholder"),false);state.cameraReady=true;markCheck("#cameraCheck",true,"Camera is ready",1);
    $("#detectorStatus").className="detector-status";$("#detectorStatus").lastChild.textContent=" Loading MediaPipe body and hand models…";
    await vision.initialize();
    if(generation!==state.practiceGeneration||state.practicePhase!=="checking"){stopCamera();return;}
    $("#detectorStatus").className="detector-status ready";$("#detectorStatus").lastChild.textContent=" Automatic landmark detection is running";
    state.visionActive=true; requestAnimationFrame(visionLoop);
  } catch(error) {
    state.cameraReady=false;markCheck("#cameraCheck",false,"Camera access is required",1);
    $("#detectorStatus").className="detector-status error";$("#detectorStatus").lastChild.textContent=` ${error.message?.includes("camera")?"Camera access failed":"Landmark models could not start"}`;
    toast("Camera and landmark detection are required to record.","error");
  }
  updateRecordReady();
}
function resetReadiness(){
  state.lightReady=false;state.shouldersReady=false;state.handsReady=false;state.framingReady=false;state.readyFrames=0;state.okGestureFrames=0;state.lastVisionRun=0;
  markCheck("#cameraCheck",false,"Waiting for access",1);markCheck("#lightCheck",false,"Checking brightness and contrast",2);
  markCheck("#frameCheck",false,"Looking for both shoulders",3);markCheck("#handsCheck",false,"Looking for both hands and fingers",4);
  const prompt=$("#gesturePrompt");prompt.className="gesture-prompt";prompt.querySelector("small").textContent="Once ready, hold an OK sign with either hand";
}
function markCheck(selector,ready,message,number){const el=$(selector);el.classList.toggle("ready",ready);el.querySelector("small").textContent=message;el.querySelector(":scope > span").textContent=ready?"✓":String(number);}
function updateRecordReady(){
  const button=$("#recordButton");
  if(state.practicePhase==="recording"){button.disabled=false;button.textContent="Stop recording";return;}
  if(state.practicePhase!=="checking"){button.disabled=true;return;}
  button.textContent="Start recording";button.disabled=!(state.cameraReady&&state.framingReady&&$("#consentCheck").checked);
}
$("#consentCheck").addEventListener("change",updateRecordReady);

function visionLoop(now){
  if(!state.visionActive||!state.stream)return;
  if(now-state.lastVisionRun>140){
    state.lastVisionRun=now;
    try{
      const result=vision.analyze($("#cameraPreview"));
      if(result){
        state.lightReady=result.lighting.ready;state.shouldersReady=result.shouldersReady;state.handsReady=result.handsReady;
        const allReady=result.lighting.ready&&result.shouldersReady&&result.handsReady;
        state.readyFrames=allReady?Math.min(10,state.readyFrames+1):0;state.framingReady=state.readyFrames>=6;
        markCheck("#lightCheck",result.lighting.ready,result.lighting.message,2);
        markCheck("#frameCheck",result.shouldersReady,result.bodyMessage,3);markCheck("#handsCheck",result.handsReady,result.handsMessage,4);
        if(allReady&&!state.framingReady)$("#handsCheck small").textContent=`Hold position… ${state.readyFrames}/6 stable frames`;
        if(state.practicePhase==="recording"&&state.recorder?.state==="recording"){
          const timestamp=performance.now()-state.recordStarted;
          state.qualitySamples.push({timestamp,light:result.lighting.ready,shoulders:result.shouldersReady,hands:result.handsReady,visibleHandCount:result.visibleHandCount});
          if(result.feature){result.feature.timestamp=timestamp;state.learnerFeatures.push(result.feature);}
        }
        updateRecordReady();
        updateGestureStart(result);
      }
    }catch(error){console.warn("Landmark frame skipped",error);}
  }
  requestAnimationFrame(visionLoop);
}
function updateGestureStart(result){
  const prompt=$("#gesturePrompt"),eligible=state.practicePhase==="checking"&&state.framingReady&&$("#consentCheck").checked;
  prompt.classList.toggle("eligible",eligible);if(!eligible){state.okGestureFrames=0;prompt.classList.remove("detected");prompt.querySelector("small").textContent="Once ready, hold an OK sign with either hand";return;}
  if(result.okGesture)state.okGestureFrames+=1;else state.okGestureFrames=Math.max(0,state.okGestureFrames-1);
  prompt.querySelector("small").textContent=result.okGesture?`OK sign detected · hold ${Math.min(3,state.okGestureFrames)}/3`:"Show an OK sign with either hand to begin";
  if(state.okGestureFrames>=3){prompt.classList.add("detected");prompt.querySelector("small").textContent="OK detected — starting countdown";startCountdown();}
}
function stopCamera(){state.visionActive=false;if(state.stream){state.stream.getTracks().forEach(track=>track.stop());state.stream=null;}const preview=$("#cameraPreview");preview.pause();preview.srcObject=null;state.cameraReady=false;}

$("#recordButton").addEventListener("click",()=>state.practicePhase==="recording"?stopRecording():startCountdown());
function startCountdown(){
  if(state.practicePhase!=="checking"||$("#recordButton").disabled)return;
  clearRecordingTimers();state.practicePhase="countdown";updateRecordReady();show($("#countdownOverlay"));
  let count=3;$("#countdownNumber").textContent=count;
  state.countdownInterval=setInterval(()=>{
    count-=1;
    if(count>0){const number=$("#countdownNumber");number.textContent=count;number.style.animation="none";requestAnimationFrame(()=>number.style.animation="");return;}
    clearInterval(state.countdownInterval);state.countdownInterval=null;show($("#countdownOverlay"),false);startRecording();
  },1000);
}
function startRecording(){
  if(!state.stream){state.practicePhase="checking";updateRecordReady();return;}
  state.chunks=[];state.learnerFeatures=[];state.clipFeatures=[];state.qualitySamples=[];
  state.recorder=new MediaRecorder(state.stream,{mimeType:MediaRecorder.isTypeSupported("video/webm;codecs=vp9")?"video/webm;codecs=vp9":"video/webm"});
  const recorder=state.recorder;
  recorder.ondataavailable=event=>{if(event.data.size)state.chunks.push(event.data);};
  recorder.onstop=()=>{const blob=new Blob(state.chunks,{type:recorder.mimeType});state.recorder=null;prepareClip(blob);};
  state.practicePhase="recording";recorder.start(250);state.recordStarted=performance.now();$("#recordTimer").textContent="0:00";show($("#recordingBadge"));updateRecordReady();
  state.recordInterval=setInterval(()=>{const elapsed=(performance.now()-state.recordStarted)/1000;$("#recordTimer").textContent=formatTime(elapsed);if(elapsed>=20)stopRecording();},250);
}
function stopRecording(){
  if(state.practicePhase!=="recording")return;
  state.practicePhase="processing";clearRecordingTimers();show($("#recordingBadge"),false);$("#recordTimer").textContent="0:00";$("#recordButton").textContent="Preparing review…";$("#recordButton").disabled=true;
  if(state.recorder?.state==="recording")state.recorder.stop();
}
function clearRecordingTimers(){if(state.recordInterval){clearInterval(state.recordInterval);state.recordInterval=null;}if(state.countdownInterval){clearInterval(state.countdownInterval);state.countdownInterval=null;}show($("#countdownOverlay"),false);}

function prepareClip(blob){
  if(state.clipUrl)URL.revokeObjectURL(state.clipUrl);state.clip=blob;state.clipUrl=URL.createObjectURL(blob);const video=$("#reviewVideo");
  state.practicePhase="review";stopCamera();show($("#liveMirrorBadge"),false);show($("#cameraPreview"),false);show($("#cameraPlaceholder"),false);
  show(video);show($("#readinessArea"),false);show($("#reviewArea"));show($("#recordButton"),false);show($("#retakeButton"));show($("#useClipButton"));
  $("#useClipButton").disabled=true;$("#analysisStatus").textContent="Opening your recording…";
  video.onloadedmetadata=()=>{
    state.clipDuration=Number.isFinite(video.duration)&&video.duration!==Infinity?video.duration:(performance.now()-state.recordStarted)/1000;
    $("#trimStart").value=0;$("#trimEnd").value=100;updateTrim();
    state.clipFeatures=[...state.learnerFeatures];finishClipAnalysis();video.currentTime=0;video.play().catch(()=>{});
  };
  video.onerror=()=>{$("#analysisStatus").textContent="This video format cannot be played in your browser";toast("The recording could not be opened. Try WebM or MP4.","error");};
  video.srcObject=null;video.src=state.clipUrl;video.load();
}
function finishClipAnalysis(){
  const trim=trailingHandsTrim(state.qualitySamples,state.clipDuration);$("#trimStart").value=0;$("#trimEnd").value=Math.round(trim.end);updateTrim();
  $("#analysisStatus").textContent=state.clipFeatures.length>=4?`${state.clipFeatures.length} landmark frames · ${trim.trimmed?"trailing hand-loss removed":"full clip retained"}`:"Clip ready · landmark coverage is too low for similarity scoring";
  $("#useClipButton").disabled=false;
}
function reviewTrimRange(){return {start:+$("#trimStart").value/100*state.clipDuration,end:+$("#trimEnd").value/100*state.clipDuration};}
function updateTrim(){
  const start=+$("#trimStart").value,end=+$("#trimEnd").value;
  if(start>end-5){if(this===$("#trimStart"))$("#trimStart").value=end-5;else $("#trimEnd").value=start+5;}
  const range=reviewTrimRange();$("#trimStartOut").textContent=formatTime(range.start);$("#trimEndOut").textContent=formatTime(range.end);
  const video=$("#reviewVideo");if(video.readyState>=1&&!state.syncPlaying&&(video.currentTime<range.start||video.currentTime>=range.end))video.currentTime=range.start;
}
$("#trimStart").addEventListener("input",updateTrim);$("#trimEnd").addEventListener("input",updateTrim);
$("#reviewLoopButton").addEventListener("click",()=>{state.reviewLoop=!state.reviewLoop;$("#reviewLoopButton").setAttribute("aria-pressed",state.reviewLoop);});
$("#reviewVideo").addEventListener("play",()=>{if(state.syncPlaying)return;const {start,end}=reviewTrimRange();if($("#reviewVideo").currentTime<start||$("#reviewVideo").currentTime>=end-.025)$("#reviewVideo").currentTime=start;});
$("#reviewVideo").addEventListener("timeupdate",()=>{
  if(state.syncPlaying)return;const video=$("#reviewVideo"),{start,end}=reviewTrimRange();
  if(video.currentTime>=end-.025){if(state.reviewLoop){video.currentTime=start;if(!video.paused)video.play().catch(()=>{});}else if(!video.paused){video.pause();video.currentTime=end;}}
});
$("#retakeButton").addEventListener("click",async()=>{resetPracticeSession(false);show($("#practiceState"));show($("#practiceActions"));show($("#readinessArea"));state.practicePhase="checking";await startCamera();});
$("#useClipButton").addEventListener("click",assessClip);
async function assessClip(){
  const button=$("#useClipButton");button.disabled=true;button.textContent="Using clip…";
  const startMs=+$("#trimStart").value/100*state.clipDuration*1000,endMs=+$("#trimEnd").value/100*state.clipDuration*1000,duration=(endMs-startMs)/1000;
  const features=state.clipFeatures.filter(frame=>frame.timestamp>=startMs&&frame.timestamp<=endMs).map(frame=>({...frame,timestamp:frame.timestamp-startMs}));
  try{
    const sampleCount=Math.max(1,state.qualitySamples.length);
    const completeRatio=features.length/Math.max(1,state.clipDuration*7);const lightRatio=state.qualitySamples.filter(sample=>sample.light).length/sampleCount;const bodyRatio=state.qualitySamples.filter(sample=>sample.shoulders&&sample.hands).length/sampleCount;
    const qualityScore=Math.round(Math.min(100,completeRatio*60+lightRatio*18+bodyRatio*22));
    const quality={score:qualityScore,status:qualityScore>=78?"Good landmark coverage":qualityScore>=55?"Usable with limits":"Low-confidence recording"};
    let dtw=null,cues=["Keep both shoulders and every finger visible throughout the clip, then re-record for similarity feedback."];
    if(features.length>=4){
      dtw=assessWithDtw(state.result.motion,features,duration);
      const gloss=state.result.glosses[dtw.signIndex]||"this section";
      const weakest=dtw.hands<dtw.trajectory?"Hand shape and path differ most; keep both hands visible and compare the finger positions.":"Arm trajectory differs most; follow the elbow and wrist path more closely.";
      cues=[dtw.timing>=82?"Your overall timing is close to the reference.":"Try matching the reference pace more closely.",`The largest aligned difference appears around ${gloss}.`,weakest];
    }
    displayAssessment({quality,dtw,cues});state.accepted=true;show(button,false);show($("#retakeButton"));show($("#syncButton"));toast(dtw?"Experimental DTW feedback is ready.":"Clip saved. Re-record for similarity feedback.");
  }catch(error){toast(error.message||"Feedback could not be created.","error");button.disabled=false;button.textContent="Use this clip";}
}
function displayAssessment(data){
  show($("#resultsSection"));$("#qualityScore").textContent=data.quality.score;$("#qualityStatus").textContent=data.quality.status;
  if(data.dtw){$("#similarityBand").textContent=data.dtw.band;$("#motionScore").textContent=data.dtw.score;$("#timingScore").textContent=`${data.dtw.timing}%`;$("#handsScore").textContent=`${data.dtw.hands}%`;$("#trajectoryScore").textContent=`${data.dtw.trajectory}%`;$("#upperBodyScore").textContent=`${data.dtw.upperBody}%`;$("#dtwDistance").textContent=`Constrained multivariate DTW distance: ${data.dtw.distance} · uncalibrated`;}
  else{$("#similarityBand").textContent="Not enough landmark data";$("#motionScore").textContent="—";[$("#timingScore"),$("#handsScore"),$("#trajectoryScore"),$("#upperBodyScore")].forEach(element=>element.textContent="—");$("#dtwDistance").textContent="Similarity was not calculated for this clip.";}
  $("#feedbackCues").innerHTML=data.cues.map(cue=>`<li>${escapeHtml(cue)}</li>`).join("");$("#resultsSection").scrollIntoView({behavior:"smooth",block:"nearest"});
}

function resetPracticeSession(returningToText=false){
  state.practiceGeneration+=1;
  clearRecordingTimers();
  if(state.recorder?.state==="recording"){state.recorder.onstop=null;state.recorder.stop();}
  state.recorder=null;stopCamera();state.practicePhase="idle";state.accepted=false;state.syncPlaying=false;state.reviewLoop=false;state.chunks=[];state.learnerFeatures=[];state.clipFeatures=[];state.qualitySamples=[];state.clipDuration=0;state.recordStarted=0;
  if(state.clipUrl)URL.revokeObjectURL(state.clipUrl);state.clip=null;state.clipUrl=null;
  const review=$("#reviewVideo");review.pause();review.removeAttribute("src");review.load();show(review,false);
  $("#consentCheck").checked=false;$("#recordTimer").textContent="0:00";$("#recordButton").textContent="Start recording";$("#recordButton").disabled=true;$("#useClipButton").textContent="Use this clip";$("#useClipButton").disabled=true;$("#reviewLoopButton").setAttribute("aria-pressed","false");
  show($("#recordingBadge"),false);show($("#countdownOverlay"),false);show($("#reviewArea"),false);show($("#resultsSection"),false);show($("#syncButton"),false);show($("#retakeButton"),false);show($("#useClipButton"),false);show($("#recordButton"));show($("#readinessArea"));show($("#cameraPreview"),false);show($("#liveMirrorBadge"),false);show($("#cameraPlaceholder"));
  $$('[data-view]').forEach(button=>button.disabled=false);$("#syncButton").textContent="Play together";
  setPlayback(false);resetReadiness();
  if(returningToText){show($("#practiceState"),false);show($("#composeState"));show($("#practiceActions"),false);show($("#composeActions"));}
}
function returnToText(){resetPracticeSession(true);toast("Practice session cleared.");}

$("#syncButton").addEventListener("click",()=>{
  const video=$("#reviewVideo");state.syncPlaying=!state.syncPlaying;signer.setView("front");updateViewButtons("front");$$('[data-view]').forEach(button=>button.disabled=state.syncPlaying);
  if(state.syncPlaying){state.currentTime=0;video.currentTime=0;video.playbackRate=state.speed;video.play();setPlayback(true);$("#syncButton").textContent="Pause together";}else{video.pause();setPlayback(false);$("#syncButton").textContent="Play together";$$('[data-view]').forEach(button=>button.disabled=false);}
});
$("#reviewVideo").addEventListener("ended",()=>{if(state.syncPlaying){state.syncPlaying=false;setPlayback(false);$("#syncButton").textContent="Play together";$$('[data-view]').forEach(button=>button.disabled=false);}else if(state.reviewLoop){$("#reviewVideo").currentTime=reviewTrimRange().start;$("#reviewVideo").play().catch(()=>{});}});
$("#deleteRecording").addEventListener("click",returnToText);

const dialog=$("#infoDialog");[$("#aboutButton"),$("#helpButton")].forEach(button=>button.addEventListener("click",()=>dialog.showModal()));
[$("#closeDialog"),$("#dialogDone")].forEach(button=>button.addEventListener("click",()=>dialog.close()));
dialog.addEventListener("click",event=>{if(event.target===dialog)dialog.close();});

updateSourceLanguage();$("#sourceText").dispatchEvent(new Event("input"));
