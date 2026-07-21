# Text-to-Swiss Sign Language Learning Web App — Plan

## 1. Goal and scope

Build a web application where a learner enters German, French, or Italian text, selects the corresponding Swiss sign language, and receives an animated source-pose skeleton. They can study it with normal video-like controls, record their own attempt, and receive a pose-based similarity result.

The initial languages are deliberately paired with the source project’s available lexicons:

| Written language | Target signed language | IANA signed-language code |
| --- | --- | --- |
| German | Swiss German Sign Language | `sgg` |
| French | Swiss French Sign Language | `ssr` |
| Italian | Swiss Italian Sign Language | `slf` |

This is a learning aid, not a certified translation or assessment service. Sign languages are distinct natural languages, and a gloss/lexicon pipeline can produce incomplete or linguistically imperfect output. The interface must label generated results as a proposed signing rendition and provide clear feedback/reporting paths for native-sign-language review.

## 2. Technology decision: Three.js pose renderer

Use **Three.js** to render the timed body, hand, and face landmarks directly.

Why:

- The product needs web-native play, pause, seeking, speed multipliers, camera controls, and replay; Three.js supports all of these without rendering a new video per request.
- The generated pose can be stored as timed skeletal/keypoint data and sampled by the browser’s animation loop.
- The same page can use the webcam (`getUserMedia`) for learner recording and show a reference/user comparison view.
- It avoids the latency, queueing, storage, and device-format problems of rendering an MP4 for every sentence.

## 3. Existing translation foundation

The backend will use [`sign-language-processing/spoken-to-signed-translation`](https://github.com/sign-language-processing/spoken-to-signed-translation), which provides `text_to_gloss_to_pose` for spoken text → glosses → a pose file. Its documented source/target pairs are `de` → `sgg`, `fr` → `ssr`, and `it` → `slf`; the source project also distinguishes the available glossers by language. The repository’s local `assets/lexicon` layout should be verified and treated as the initial lexicon source.

Request-time conceptual flow:

```text
Learner text + selected written/signed language
        ↓
Input validation and language-pair selection
        ↓
Text → gloss (chosen supported glosser)
        ↓
Gloss → lexicon pose; crop/concatenate/smooth
        ↓
Canonical timed pose sequence
        ├─→ Three.js landmark renderer → interactive skeleton lesson
        └─→ Reference pose features → DTW comparison target
```

The project uses the source project’s **pose output**, not its optional pose-to-video GAN stage. The landmarks are displayed directly so the reference remains controllable and inspectable.

## 4. User experience

### Application navigation and Translate screen

The initial application navigation is a persistent sidebar:

- **Translate** — the active, first-release workflow described below.
- **Learn** — visible as a future destination but disabled or marked “Coming soon” until its lesson/curriculum scope is designed.

The Translate page uses a two-column layout with **equal-sized panels**. It must remain usable on smaller screens by stacking the panels vertically while preserving the same sequence.

| Left panel: learner input / attempt | Right panel: generated reference |
| --- | --- |
| A language selector at the top selects the user’s typed written language: German, French, or Italian. | A language selector at the top selects the target Swiss sign language: Swiss German Sign Language (`sgg`), Swiss French Sign Language (`ssr`), or Swiss Italian Sign Language (`slf`). The UI should recommend/limit valid written-to-signed pairs rather than implying they are interchangeable. |
| Before translation: text area, character guidance, and the **Translate** action. | Before translation: a clear empty state explaining that the generated signing animation will appear here. |
| After translation: retains the input text and provides a **Try** button at the bottom of this panel. | After translation: shows the animated pose skeleton and playback controls: play/pause, restart, draggable timeline, speed multiplier, loop, selectable loop segment, mirror mode, and camera views. |
| After a successful attempt: replaces or overlays the text-entry area with the learner’s recorded/uploaded video, while preserving a way to return to/edit the text. | Remains the stable reference animation for the exact translation the learner is attempting. |

The top selectors and Translate action create one explicit translation/attempt session. Store the selected language pair, text, generated gloss/pose version, and reference animation ID with that session so the subsequent learner recording is never compared to the wrong animation.

### Translation and lesson

1. User selects one of three explicitly supported written-language / Swiss-sign-language pairs.
2. User types or pastes a short sentence, sees character/length guidance, and requests a translation.
3. The app displays the original text, generated glosses (with a plain-language explanation of what glosses are), unsupported-word warnings, and the source-pose skeleton.
4. The skeleton player has:
   - play/pause and restart;
   - draggable timeline/scrubbing and frame/short-interval stepping;
   - speed settings: 0.25×, 0.5×, 0.75×, 1×, 1.25×, and 1.5×;
   - loop-selection/repeat mode: learner can select a timeline interval and repeat just that sign or short sequence;
   - mirror mode that horizontally flips the reference view to make imitation easier; display a persistent “Mirrored” indicator so the user understands left/right presentation has been reversed;
   - front/side camera presets and optional orbit/zoom.
5. The user may save a lesson or share a non-sensitive lesson URL if accounts are later added.

### Practice and feedback

1. Selecting **Try** opens a camera-practice state inside the left panel. User may record through the webcam; upload can be offered as a secondary option if it passes the same checks.
2. Before enabling **Start recording**, run a live readiness check. The preview must detect exactly one person and require, at minimum, a visible face/head, both shoulders, at least the upper half of the torso, both elbows/wrists, and both hands/finger landmarks with adequate confidence. It should also check lighting, stable framing, and that another person is not in view.
3. Show an understandable live checklist—e.g., “Move back so both hands are visible” or “More light is needed”—rather than exposing landmark scores. The start button remains disabled until all required checks pass; include an accessible text alternative to the visual indicator.
4. Obtain recording consent, record a bounded clip, and let the learner review/re-record before securely uploading it. Automatically detect the likely start and end of signing from sustained hand/body motion, then trim leading/trailing inactive frames before comparison. Let the learner review or adjust the trim points so deliberate preparation/closing signs are not accidentally removed.
5. Once accepted, show the learner’s recorded video in the left panel and keep the generated signer in the right panel. The signer may be freely rotated, panned, and zoomed during individual study. Provide normal per-video controls and a **Play together / Pause together** toggle that synchronizes start, pause, restart, seeking, and selected speed as closely as media timing allows. Enabling synchronized playback must snap the signer camera back to the documented default front view and lock it for that comparison run; leaving synchronized playback restores free camera controls.
6. The server extracts the learner’s pose sequence and aligns it against the exact generated reference pose for that translation session.
7. Display two distinct results **below the left panel**: (a) a recording-quality score/status that reports whether the camera framing and landmark data were sufficient for reliable assessment, and (b) the qualified practice-similarity score. Also show timeline markers and targeted cues such as “timing differs near the second sign” or “right-hand path is less similar.” It must never claim a user is “fluent” or “correct” from this score alone.
8. The user can delete the uploaded recording and its derived pose data.

## 5. Architecture

| Layer | Responsibilities |
| --- | --- |
| Web client | Input UI, job status, Three.js skeleton player, webcam capture/upload, controls, score visualization, consent/deletion UI. |
| Application API | Authentication/session handling, input validation, job creation, lesson/recording metadata, signed upload/download URLs, rate limiting. |
| Translation worker | Runs text-to-gloss-to-pose using pinned models/lexicons, records glosses and diagnostics, converts pose into a versioned canonical representation. |
| Pose/animation worker | Converts canonical pose to compact browser animation data; validates continuity, joint coverage, duration, and coordinate conventions. |
| Assessment worker | Extracts body/hand keypoints from learner video, quality-checks them, normalizes them, runs DTW, and creates explainable per-region/per-time results. |
| Data stores | Relational database for metadata; object storage for lexicons, pose artifacts, and time-limited learner videos; queue for long-running jobs. |

Keep all ML/translation and video-processing work asynchronous. The API should return a job ID immediately and the client should receive state through polling or server-sent events. Cache deterministic translation outputs by normalized input, language pair, model/lexicon version, and pipeline configuration.

## 6. Pose-skeleton integration plan

This is the most important technical spike before UI polish.

1. Inspect actual `.pose` files produced by the selected lexicons: frame rate, joint schema, hand/facial landmarks, coordinate units, confidence values, and missing-data conventions.
2. Define a versioned canonical pose schema (for example, JSON/MessagePack with timestamps, named landmarks, coordinate space, and provenance). Store the original pose artifact alongside it.
3. Map named source landmarks into stable body, hand, and face line connections without a retargeting layer.
4. Fill missing hand frames with wrist-anchored neutral landmarks so hands remain visible without inventing motion elsewhere.
5. Establish coordinate axes, scale, and left/right mapping. Automated tests and visual fixtures must catch mirrored hands, discontinuities, and dropped frames.
6. Let Three.js interpolate timestamped landmark frames. Seeking must use indexed keyframes rather than replaying from the beginning.
7. Have fluent signers review sample sentences in all three languages before presenting the skeleton as a learning reference.

If the source pose lacks reliable finger or non-manual information, show that limitation in product copy and make that a release blocker for any lesson that purports to teach those distinctions.

## 7. Dynamic Time Warping assessment design

DTW should compare **motion features**, not raw uploaded pixels.

### Reference and learner preparation

- Generate the reference feature sequence from the canonical pose shown by the skeleton player.
- Extract learner landmarks from each video using one consistently versioned full-body-and-hands pose estimator. Retain landmarks, confidence, timestamps, and quality statistics; do not use an estimator’s identity or demographic attributes.
- Reject or request re-recording when key landmarks are missing too often, hands are out of frame, the video is too short/long, or average confidence is below a documented threshold.
- Normalize both streams: resample to a common temporal rate; centre on torso/shoulders; scale by shoulder width or torso length; make orientation handling explicit; and derive wrist-relative finger, elbow/shoulder, hand-path, velocity, and hand-shape features.

### Alignment and score

- Use constrained, multivariate DTW with a warping window so an extremely slow or fast attempt cannot align unrealistically.
- Weight hands and fingers most heavily, then wrists/arms, then torso/head; tune these weights with signer-reviewed examples.
- Use joint confidence to down-weight unreliable learner frames.
- Convert normalized DTW distance to a calibrated 0–100 *practice similarity* score only after validation data exists. Until then, expose distance bands and “experimental” wording rather than an authoritative percentage.
- Produce sub-scores for timing, left/right hand trajectory, and upper body only when the input quality supports them. The UI should identify which evidence is weak instead of fabricating precision.

### Validation

Create a consented benchmark set containing correct examples, common learner errors, varying speeds, camera angles, skin tones, clothing, and lighting. Measure agreement between DTW feedback and ratings from qualified sign-language instructors. Calibrate by language and sentence/sign complexity; do not assume one universal threshold.

## 8. Privacy, safety, licensing, and accessibility

- Treat learner recordings and pose data as sensitive personal data. Require explicit recording/upload consent, encrypt in transit and at rest, use short-lived signed URLs, separate identifiers from media, enforce retention/deletion policies, and log access.
- Default to deleting raw learner video after pose extraction and user review, retaining it only with an explicit opt-in. Provide accountless deletion tokens if accountless practice is supported.
- Confirm the licenses and permitted redistribution/hosting terms for the source pipeline, each downloaded SignSuisse lexicon, and the pose estimator. The pipeline repository itself is MIT, but this does not automatically grant rights for all downloaded datasets or assets.
- Involve Deaf community members and qualified sign-language linguists/instructors throughout design, content review, and scoring validation. Avoid calling glosses the sign language itself or positioning automatic scoring as a substitute for human teaching.
- Meet keyboard navigation, captions/text equivalents, contrast, reduced-motion, responsive layout, and screen-reader requirements. Playback controls need accessible labels and keyboard shortcuts.

## 9. Delivery phases and exit criteria

### Phase 0 — feasibility and governance

- Confirm all three lexicons are downloadable, compatible, and legally usable for the intended hosting model.
- Run representative short inputs through the pipeline; inventory failure modes and unsupported vocabulary.
- Complete the pose-schema/Three.js-skeleton spike and secure community/instructor partners.

**Exit:** a reviewed proof of concept renders one sentence from each language pair with correctly mapped hands and stable playback.

### Phase 1 — translation lesson MVP

- Build the API/worker job flow, pipeline wrapper, artifact storage, caching, and basic monitoring.
- Build text entry, language selector, job progress/error states, gloss display, and accessible Three.js player.
- Add playback speed, pause, seek, loop, view controls, and a transparent limitations panel.

**Exit:** a user can create and replay an animation for supported short input in each of the three language pairs; rejected/unknown inputs fail clearly rather than silently generating misleading output.

### Phase 2 — recording and upload

- Add consented browser recording, upload, review/re-record, quality guidance, secure media handling, and deletion.
- Add pose extraction and input-quality diagnostics.

**Exit:** accepted recordings produce a normalized learner pose sequence, while poor recordings receive a specific re-record request.

### Phase 3 — DTW feedback (experimental)

- Implement reference/learner feature pipelines, constrained DTW, explanation artifacts, and per-region visualizations.
- Test reliability with the consented benchmark; tune only against instructor-reviewed labels.

**Exit:** feedback is reproducible for the same inputs, transparently labelled experimental, and has measured agreement with human assessment above a pre-agreed threshold.

### Phase 4 — beta quality and launch readiness

- Complete sign-language community review, accessibility audit, performance/security testing, operational runbooks, and moderation/support process.
- Add analytics that measure system health and usability without retaining unnecessary media or text.

**Exit:** approved privacy/licensing review, documented model/lexicon versions, acceptable uptime/latency/error targets, and community sign-off on language and learning claims.

## 10. Suggested initial backlog order

1. License/data-rights verification and representative pipeline run.
2. Pose-file inspection and canonical-schema decision.
3. Single-sign skeleton rendering and missing-landmark handling.
4. End-to-end one-sentence Three.js animation prototype.
5. Translation jobs, storage, and language-pair validation.
6. Lesson page and accessible playback controls.
7. Recording/upload/deletion workflow.
8. Learner pose extraction and recording-quality checks.
9. DTW baseline with no misleading percentage score.
10. Signer-led evaluation, calibration, accessibility hardening, and beta launch.

## 11. Open decisions to resolve before implementation

- Which deployment environment and cloud region meet privacy/residency obligations?
- Will the first release be anonymous, account-based, or both, and what exact video retention period applies?
- Which source pipeline glosser/version will be enabled for each language pair, and who signs off on output quality?
- What skeleton styling is clearest and most culturally appropriate to participating signing communities?
- What instructor-reviewed validation threshold is required before a numeric similarity score is shown?
- Is webcam recording allowed for minors, and if so, what parental-consent and safeguarding workflow is required?

## References

- [Spoken-to-Signed Translation project README](https://github.com/sign-language-processing/spoken-to-signed-translation) — pipeline commands, supported language pairs, glossers, lexicon lookup, pose concatenation/smoothing, and licensing.
- [Project paper: *An Open-Source Gloss-Based Baseline for Spoken to Signed Language Translation*](https://arxiv.org/abs/2305.17714).
