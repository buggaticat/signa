import { FilesetResolver, PoseLandmarker, HandLandmarker } from "/static/vendor/mediapipe/vision_bundle.mjs";

const REQUIRED_POSE = {
  face: [0, 2, 5, 7, 8],
  shoulders: [11, 12],
  elbows: [13, 14],
  wrists: [15, 16],
  torso: [23, 24],
};
const BODY_POINTS = [11, 12, 13, 14, 15, 16, 0];
const BODY_WEIGHTS = [1, 1, 2, 2, 3, 3, .6];

function visible(landmark, threshold = .55) {
  return landmark && (landmark.visibility ?? 1) >= threshold && (landmark.presence ?? 1) >= threshold &&
    landmark.x > .025 && landmark.x < .975 && landmark.y > .025 && landmark.y < .975;
}

function mean(values) { return values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length); }
function distance(a,b) { return Math.hypot(a.x-b.x,a.y-b.y,(a.z||0)-(b.z||0)); }

export function isOkGesture(landmarks) {
  if (!landmarks || landmarks.length < 21) return false;
  const palmSize = distance(landmarks[0], landmarks[9]);
  if (palmSize < .025) return false;
  const pinchClosed = distance(landmarks[4], landmarks[8]) < palmSize * .42;
  const extendedFingers = [[12,10],[16,14],[20,18]].every(([tip,pip]) =>
    distance(landmarks[tip], landmarks[0]) > distance(landmarks[pip], landmarks[0]) * 1.12
  );
  return pinchClosed && extendedFingers;
}

function lightingFrom(video, canvas, context) {
  canvas.width = 64; canvas.height = 48;
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
  const luminance = [];
  for (let index = 0; index < pixels.length; index += 4) {
    luminance.push(.2126 * pixels[index] + .7152 * pixels[index + 1] + .0722 * pixels[index + 2]);
  }
  const average = mean(luminance);
  const variance = mean(luminance.map(value => (value - average) ** 2));
  const clipped = luminance.filter(value => value < 8 || value > 247).length / luminance.length;
  return {
    ready: average >= 45 && average <= 220 && Math.sqrt(variance) >= 18 && clipped < .38,
    average,
    contrast: Math.sqrt(variance),
    message: average < 45 ? "More light is needed" : average > 220 ? "Move away from strong light" : Math.sqrt(variance) < 18 ? "Increase light contrast" : clipped >= .38 ? "Avoid deep shadows or glare" : "Lighting is clear",
  };
}

function normalizedPoint(landmark, centre, scale, axes, yUp = false, zOffset = 0) {
  const deltaX=landmark.x-centre.x;
  const deltaY=yUp?centre.y-landmark.y:landmark.y-centre.y;
  return [
    (deltaX*axes.x.x+deltaY*axes.x.y)/scale,
    (deltaX*axes.y.x+deltaY*axes.y.y)/scale,
    ((landmark.z || 0) + zOffset - centre.z) / scale,
  ];
}

function buildFeatureFrame(body, hands, timestamp, yUp = false) {
  const shoulders = [...body.shoulders].sort((a,b)=>a.landmark.x-b.landmark.x);
  const centre = {
    x: (shoulders[0].landmark.x + shoulders[1].landmark.x) / 2,
    y: (shoulders[0].landmark.y + shoulders[1].landmark.y) / 2,
    z: ((shoulders[0].landmark.z || 0) + (shoulders[1].landmark.z || 0)) / 2,
  };
  const shoulderLength = Math.hypot(
    shoulders[0].landmark.x - shoulders[1].landmark.x,
    shoulders[0].landmark.y - shoulders[1].landmark.y,
  );
  const scale = Math.max(.08,shoulderLength);
  const shoulderDx=(shoulders[1].landmark.x-shoulders[0].landmark.x)/Math.max(.0001,shoulderLength);
  const shoulderDy=(yUp?shoulders[0].landmark.y-shoulders[1].landmark.y:shoulders[1].landmark.y-shoulders[0].landmark.y)/Math.max(.0001,shoulderLength);
  const axes={x:{x:shoulderDx,y:shoulderDy},y:{x:-shoulderDy,y:shoulderDx}};
  const values = [], weights = [], regions = [];
  const add = (landmark, weight, region, confidence = 1, zOffset = 0) => {
    values.push(...normalizedPoint(landmark, centre, scale, axes, yUp, zOffset));
    weights.push(weight * confidence, weight * confidence, weight * .45 * confidence);
    regions.push(region, region, region);
  };
  const orderedBody = [
    ...body.shoulders.sort((a, b) => a.landmark.x - b.landmark.x),
    ...body.elbows.sort((a, b) => a.landmark.x - b.landmark.x),
    ...body.wrists.sort((a, b) => a.landmark.x - b.landmark.x),
    body.head,
  ];
  orderedBody.forEach(({ landmark, confidence = 1 }, position) =>
    add(landmark, BODY_WEIGHTS[position], position < 2 || position === 6 ? "upper" : "trajectory", confidence));
  [...hands].sort((a, b) => a.landmarks[0].x - b.landmarks[0].x).forEach(hand =>
    hand.landmarks.forEach(landmark => add(landmark, 4, "hands", hand.confidence, hand.zOffset || 0)));
  return { timestamp, values, weights, regions };
}

function normalizeFrame(pose, hands, timestamp) {
  if (!pose) return null;
  const posePoints = indices => indices.map(index => ({landmark:pose[index],confidence:pose[index].visibility ?? .7}));
  const sortedWrists = posePoints([15,16]).sort((a,b) => a.landmark.x-b.landmark.x);
  const anchoredHands = [...hands].sort((a,b) => a.landmarks[0].x-b.landmarks[0].x).map((hand,index) => ({
    ...hand,
    // Hand Landmarker z is wrist-relative, whereas raw reference-hand z is
    // body-relative. Anchor it to the matching pose wrist before comparison.
    zOffset: sortedWrists[index]?.landmark.z || 0,
  }));
  return buildFeatureFrame({
    shoulders:posePoints([11,12]), elbows:posePoints([13,14]), wrists:sortedWrists,
    head:{landmark:pose[0],confidence:pose[0].visibility ?? .7},
  },anchoredHands,timestamp);
}

export class VisionReadiness {
  constructor() {
    this.pose = null;
    this.hands = null;
    this.initializing = null;
    this.lastTimestamp = 0;
    this.canvas = document.createElement("canvas");
    this.context = this.canvas.getContext("2d", { willReadFrequently: true });
  }

  async initialize() {
    if (this.pose && this.hands) return;
    if (this.initializing) return this.initializing;
    this.initializing = (async () => {
      const files = await FilesetResolver.forVisionTasks("/static/vendor/mediapipe/wasm");
      [this.pose, this.hands] = await Promise.all([
        PoseLandmarker.createFromOptions(files, {
          baseOptions: { modelAssetPath: "/static/models/pose_landmarker_lite.task" },
          runningMode: "VIDEO", numPoses: 2, minPoseDetectionConfidence: .55,
          minPosePresenceConfidence: .55, minTrackingConfidence: .55,
        }),
        HandLandmarker.createFromOptions(files, {
          baseOptions: { modelAssetPath: "/static/models/hand_landmarker.task" },
          runningMode: "VIDEO", numHands: 2, minHandDetectionConfidence: .5,
          minHandPresenceConfidence: .5, minTrackingConfidence: .5,
        }),
      ]);
    })();
    try { await this.initializing; } finally { this.initializing = null; }
  }

  analyze(video) {
    if (!this.pose || !this.hands || video.readyState < 2) return null;
    const timestamp = Math.max(performance.now(), this.lastTimestamp + 1);
    this.lastTimestamp = timestamp;
    const poseResult = this.pose.detectForVideo(video, timestamp);
    const handResult = this.hands.detectForVideo(video, timestamp);
    const poses = poseResult.landmarks || [];
    const pose = poses[0];
    const hands = (handResult.landmarks || []).map((landmarks, index) => ({
      landmarks,
      confidence: handResult.handednesses?.[index]?.[0]?.score ?? .5,
      label: handResult.handednesses?.[index]?.[0]?.categoryName || "Hand",
    }));
    const lighting = lightingFrom(video, this.canvas, this.context);
    const onePerson = poses.length === 1;
    const groups = Object.fromEntries(Object.entries(REQUIRED_POSE).map(([name, indices]) => [name, Boolean(pose) && indices.every(index => visible(pose[index]))]));
    const shouldersReady = onePerson && groups.shoulders;
    const visibleHandCount = hands.filter(hand => hand.confidence >= .5 && hand.landmarks.every(point => point.x > .015 && point.x < .985 && point.y > .015 && point.y < .985)).length;
    const handsReady = visibleHandCount === 2;
    let bodyMessage = "Keep both shoulders in view";
    if (poses.length > 1) bodyMessage = "Only one person can be in view";
    else if (shouldersReady) bodyMessage = "Both shoulders detected";
    const handsMessage = hands.length < 2 ? "Move back until both hands are visible" : !handsReady ? "Keep every finger inside the frame" : "Both hands and fingers detected";
    return {
      timestamp, onePerson, shouldersReady, handsReady, visibleHandCount, lighting,
      bodyMessage, handsMessage, pose, hands,
      okGesture: hands.some(hand => isOkGesture(hand.landmarks)),
      feature: shouldersReady && handsReady ? normalizeFrame(pose, hands, timestamp) : null,
    };
  }
}

function genericHand(wrist, side, curl) {
  const points = [{ x:wrist[0], y:wrist[1], z:wrist[2] }];
  const fingerX = [-.11,-.06,0,.06,.11];
  const lengths = [.18,.29,.33,.30,.24];
  for (let finger = 0; finger < 5; finger++) {
    for (let joint = 1; joint <= 4; joint++) {
      const progress = joint / 4;
      points.push({
        x: wrist[0] + side * fingerX[finger] * progress,
        y: wrist[1] - lengths[finger] * progress * (1 - .52 * curl),
        z: wrist[2] + .13 * curl * progress,
      });
    }
  }
  return points;
}

export function referenceFeatureSequence(motion) {
  return motion.keyframes.map(frame => {
    const raw=frame.raw_pose;
    const requiredBody=["left_shoulder","right_shoulder","left_elbow","right_elbow","left_wrist","right_wrist","head"];
    if(requiredBody.every(name=>raw?.body?.[name])&&raw?.hands?.left?.length>=21&&raw?.hands?.right?.length>=21){
      const point=value=>({x:value[0],y:value[1],z:value[2]||0});
      const body=raw.body;
      return buildFeatureFrame({
        shoulders:[body.left_shoulder,body.right_shoulder].map(landmark=>({landmark:point(landmark)})),
        elbows:[body.left_elbow,body.right_elbow].map(landmark=>({landmark:point(landmark)})),
        wrists:[body.left_wrist,body.right_wrist].map(landmark=>({landmark:point(landmark)})),
        head:{landmark:point(body.head)},
      },[
        {landmarks:raw.hands.left.map(point),confidence:1},
        {landmarks:raw.hands.right.map(point),confidence:1},
      ],frame.t*1000,true);
    }
    // Procedural motions do not have source landmarks. Keep their approximate
    // skeleton as a fallback, but SignSuisse poses above use exactly what is rendered.
    const shoulderY = 1.43, scale = .76;
    const leftHand = frame.hands.left, rightHand = frame.hands.right;
    const leftElbow = [(-.38+leftHand[0])/2-.12,(shoulderY+leftHand[1])/2-.08,(leftHand[2])/2-.04];
    const rightElbow = [(.38+rightHand[0])/2+.12,(shoulderY+rightHand[1])/2-.08,(rightHand[2])/2-.04];
    const rawBody = [[-.38,shoulderY,0],[.38,shoulderY,0],leftElbow,rightElbow,leftHand,rightHand,[0,1.89,0]];
    const values=[],weights=[],regions=[];
    const add=(point,weight,region)=>{ values.push(point[0]/scale,(shoulderY-point[1])/scale,point[2]/scale);weights.push(weight,weight,weight*.45);regions.push(region,region,region); };
    rawBody.forEach((point,index)=>add(point,BODY_WEIGHTS[index],index<2||index===6?"upper":"trajectory"));
    const sortedHands=[genericHand([leftHand[0]/scale,(shoulderY-leftHand[1])/scale,leftHand[2]/scale],-1,frame.finger),genericHand([rightHand[0]/scale,(shoulderY-rightHand[1])/scale,rightHand[2]/scale],1,frame.finger)].sort((a,b)=>a[0].x-b[0].x);
    sortedHands.forEach(hand=>hand.forEach(point=>{values.push(point.x,point.y,point.z);weights.push(4,4,1.8);regions.push("hands","hands","hands");}));
    return {timestamp:frame.t*1000,values,weights,regions};
  });
}

function frameDistance(a,b,region=null) {
  let sum=0,total=0;
  const length=Math.min(a.values.length,b.values.length);
  for(let index=0;index<length;index++) {
    if(region && a.regions[index]!==region) continue;
    const weight=Math.min(a.weights[index]||0,b.weights[index]||0);
    sum+=weight*(a.values[index]-b.values[index])**2;total+=weight;
  }
  return total ? Math.sqrt(sum/total) : 10;
}

function dtw(reference,learner,region=null) {
  const n=reference.length,m=learner.length;
  if(n<2||m<2) return {distance:10,path:[],peakFraction:0};
  const window=Math.max(Math.abs(n-m),Math.ceil(Math.max(n,m)*.28));
  const rows=Array.from({length:n+1},()=>new Float64Array(m+1).fill(Infinity));
  const prev=Array.from({length:n+1},()=>new Int8Array(m+1));rows[0][0]=0;
  for(let i=1;i<=n;i++) for(let j=Math.max(1,i-window);j<=Math.min(m,i+window);j++) {
    const cost=frameDistance(reference[i-1],learner[j-1],region);
    let best=rows[i-1][j-1],direction=0;
    if(rows[i-1][j]<best){best=rows[i-1][j];direction=1;}
    if(rows[i][j-1]<best){best=rows[i][j-1];direction=2;}
    rows[i][j]=cost+best;prev[i][j]=direction;
  }
  let i=n,j=m;const path=[];let peak={cost:-1,i:0};
  while(i>0&&j>0){const cost=frameDistance(reference[i-1],learner[j-1],region);path.push([i-1,j-1]);if(cost>peak.cost)peak={cost,i:i-1};const direction=prev[i][j];if(direction===0){i--;j--;}else if(direction===1)i--;else j--;}
  return {distance:rows[n][m]/Math.max(1,path.length),path:path.reverse(),peakFraction:peak.i/Math.max(1,n-1)};
}

function similarity(distance,scale=2.15){return Math.round(Math.max(0,Math.min(100,100*Math.exp(-distance*scale))));}

export function assessWithDtw(referenceMotion, learnerFrames, clipDuration) {
  const reference=referenceFeatureSequence(referenceMotion);
  const learner=[...learnerFrames].sort((a,b)=>a.timestamp-b.timestamp);
  const overall=dtw(reference,learner),hands=dtw(reference,learner,"hands"),trajectory=dtw(reference,learner,"trajectory"),upper=dtw(reference,learner,"upper");
  const durationRatio=Math.min(clipDuration,referenceMotion.duration)/Math.max(clipDuration,referenceMotion.duration);
  const timing=Math.round(durationRatio*100);
  const score=similarity(overall.distance);
  const signIndex=Math.min(Math.max(0,Math.floor(overall.peakFraction*(referenceMotion.keyframes.at(-1)?.sign+1||1))),referenceMotion.keyframes.at(-1)?.sign||0);
  return {
    experimental:true,score,distance:Number(overall.distance.toFixed(4)),
    band:score>=78?"Strong motion match":score>=52?"Developing motion match":"Try the movement again",
    timing,trajectory:similarity(trajectory.distance),hands:similarity(hands.distance),upperBody:similarity(upper.distance),
    peakFraction:overall.peakFraction,signIndex,
  };
}

export function trailingHandsTrim(samples,duration) {
  if(!samples.length||!duration)return {start:0,end:100,trimmed:false};
  const hasVisibleHand=sample=>sample.visibleHandCount!==undefined?sample.visibleHandCount>0:sample.handCount!==undefined?sample.handCount>0:Boolean(sample.hands);
  let tailStart=samples.length;
  while(tailStart>0&&!hasVisibleHand(samples[tailStart-1]))tailStart-=1;
  if(tailStart===samples.length)return {start:0,end:100,trimmed:false};
  const tailDuration=(duration*1000-(samples[tailStart]?.timestamp||duration*1000));
  if(tailDuration<250)return {start:0,end:100,trimmed:false};
  const lastValid=tailStart>0?samples[tailStart-1].timestamp:0;
  const end=Math.max(5,Math.min(100,(lastValid+140)/(duration*1000)*100));
  return {start:0,end,trimmed:end<99};
}
