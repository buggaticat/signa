# Noima

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Noima is a responsive prototype for exploring proposed Swiss sign-language
renditions and practising alongside an animated source-pose skeleton. Text can
be entered in any language; JigsawStack detects it and translates it into the
selected German, French, or Italian written language before the chosen Swiss
sign-language rendition is created.

## Built with Codex and GPT-5.6

I collaborated with Codex, powered by GPT-5.6, throughout Noima's development.
I used it first as a planning partner: we turned the initial idea into an
incremental roadmap covering text translation, SignSuisse pose lookup, a
browser-based signer, webcam practice, and motion feedback. I then worked with
Codex feature by feature, reviewing each result and deciding what to build or
change next instead of generating the entire application in one pass.

Codex accelerated the implementation by helping me:

- scaffold and refine the Flask, HTML, CSS, and JavaScript application;
- connect multilingual JigsawStack translation to the SignSuisse lexicons;
- inspect and process real `.pose` data, including phrase matching,
  normalization, concatenation, smoothing, and wrist correction;
- build the interactive Three.js player with seeking, speed, looping,
  mirroring, and camera controls;
- add the MediaPipe webcam-readiness checks, hands-free OK-sign countdown,
  recording lifecycle, and local pose extraction;
- implement and test the experimental normalized DTW motion comparison; and
- diagnose integration bugs, improve responsive and accessible UI states, and
  add automated backend and browser tests.

One of the most important collaborations was resolving the 3D avatar issue.
The early humanoid-avatar approach introduced unreliable retargeting: landmark
positions had to become bone rotations, which caused unstable joints and risked
distorting hand and finger motion. GPT-5.6 helped me investigate the coordinate,
rigging, and inverse-kinematics problems and compare possible fixes. I made the
product and engineering decision to remove the unfinished avatar and render the
canonical source landmarks directly in Three.js. That choice made the result
more accurate, transparent, controllable, and honest about the source data.

The key product decisions remained mine: focusing on the three Swiss language
pairs supported by the available data, keeping the selectors independent while
clearly labelling fallback motion, processing webcam video locally, treating
DTW as experimental rather than a correctness score, and not redistributing the
restricted SignSuisse dataset. Codex and GPT-5.6 served as an iterative
engineering partner--helping me explore options, write and debug code, and test
each addition--while I set the direction, evaluated trade-offs, and chose what
belonged in the final experience.

## Run locally

```powershell
python -m pip install -r requirements.txt
python app.py
```

Open `http://127.0.0.1:5000`.

The SignSuisse data is not included in this repository. Before starting the
app, obtain authorized access to the
[Signsuisse DSGS/LSF/LIS lexicon](https://www.swissubase.ch/en/catalogue/studies/20452/latest/datasets/2327/2705/overview)
and place the generated `index.csv` and pose directories under `assets/`:

```text
assets/
|-- index.csv
|-- sgg/
|-- slf/
`-- ssr/
```

The dataset is restricted to non-commercial research, and its terms prohibit
making the original or edited data available to third parties. For that
reason, all of `assets/` is intentionally ignored by Git.

The browser-ready Three.js, MediaPipe, and font-independent UI runtime is
vendored or served locally, so the signer does not depend on a CDN.

## JigsawStack Translate setup

Create an API key in the JigsawStack dashboard, then set it as an environment
variable before starting the server:

```powershell
$env:JIGSAWSTACK_API_KEY = "your-api-key"
python app.py
```

When `JIGSAWSTACK_API_KEY` is configured, the app calls JigsawStack Text
Translate without `current_language`, allowing the API to auto-detect the input
language. The translated text is what the SignSuisse lookup receives. Without
this configuration, the local prototype still accepts text already written in
the selected left-side language, but cannot translate arbitrary languages.
Keep the key out of `app.py` and other committed files.

The reference player renders the canonical body, hand, and face landmarks
directly with Three.js. Playback, seeking, speed, looping, mirroring, and camera
controls operate on this source-pose skeleton; no humanoid model or retargeting
layer is used.

## Verify

```powershell
python -m pytest -q
cmd /c npm install
cmd /c npm run test:browser
```

The tests require the locally installed SignSuisse assets. The browser smoke
test expects Chrome at its standard Windows installation path and a running
app on port 5000. Override the URL with `NOIMA_TEST_URL` if needed.

## SignSuisse lexicon integration

The app reads the populated `assets/index.csv` and its 18,173 `.pose` files:
9,030 SGG, 6,410 SSR, and 2,733 SLF entries. It uses the official
`spoken-to-signed` simple lemmatizer plus pose lookup, normalization, trimming,
concatenation, smoothing, and wrist correction. Longest-phrase matching
preserves entries such as “GUTEN MORGEN”, and the browser receives real wrist,
elbow, and individual-finger motion with source-file provenance.

Real lexicon pairs are German → SGG, French → SSR, and Italian → SLF. The
selectors remain independent as requested; combinations without matching
lexicon entries are clearly labelled as procedural fallback rather than
SignSuisse motion.

Webcam clips stay in browser memory in this prototype. MediaPipe Tasks Vision
automatically checks lighting, one-person shoulder framing, and both-hand/finger
visibility. Once ready and consented, an OK sign made with either hand can
start the 3-2-1 countdown. Recording uses a clean checking → countdown →
recording → review lifecycle; only a final contiguous section where the
two-hand requirement is lost is auto-trimmed, and returning to text deletes all
attempt state. It extracts normalized body and hand motion features for
constrained multivariate DTW against the reference motion. DTW scores remain
explicitly experimental and uncalibrated until an instructor-reviewed
validation set is available.
