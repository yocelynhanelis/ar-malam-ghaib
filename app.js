import * as THREE from 'three';
import { MindARThree } from 'mindar-image-three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

/* =========================================================
   Malam Ghaib — scan the card's text, then show AR on it.
   Step 1: read the words on the card with OCR (Tesseract.js)
   Step 2: once "MALAM" / "GHAIB" is read, open the AR view,
           which tracks the card image and draws on top of it.
   ========================================================= */

const CARD_TARGET = 'assets/card.mind';   // compiled from the card image
const CARD_ASPECT = 626 / 1000;            // card height / width
const KEYWORDS = ['MALAM', 'GHAIB'];
const SKIP_AFTER_MS = 9000;

const $ = (id) => document.getElementById(id);
const screens = ['intro', 'scan', 'found', 'ar', 'error'];
const show = (name) => screens.forEach((s) => $(s).classList.toggle('active', s === name));

let scanStream = null;
let ocrWorker = null;
let scanning = false;
let mindar = null;

/* ---------------- Navigation ---------------- */

$('startBtn').addEventListener('click', () => {
  if (location.hash === '#ar') return openAR();
  startScan();
});
$('skipBtn').addEventListener('click', () => goToAR());
document.querySelectorAll('[data-action="home"]').forEach((el) =>
  el.addEventListener('click', () => closeAR())
);

function fail(message) {
  stopScan();
  $('errorMsg').textContent = message;
  show('error');
}

function cameraErrorMessage(err) {
  if (!window.isSecureContext) return 'The camera only works over https. Open the secure link to this page.';
  if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError'))
    return 'Camera access was blocked. Allow the camera for this site in your browser settings, then try again.';
  if (err && err.name === 'NotFoundError') return 'No camera was found on this device.';
  return 'The camera could not be started. Close other apps using it and try again.';
}

/* ---------------- Step 1: read the text ---------------- */

async function startScan() {
  show('scan');
  $('scanStatus').textContent = 'Waking the reader…';
  $('scanRead').innerHTML = '&nbsp;';
  $('skipBtn').classList.add('hidden');

  if (!navigator.mediaDevices?.getUserMedia) {
    return fail('This browser cannot use the camera. Try Safari on iPhone or Chrome on Android.');
  }

  try {
    scanStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
  } catch (err) {
    return fail(cameraErrorMessage(err));
  }

  const video = $('scanVideo');
  video.srcObject = scanStream;
  await video.play().catch(() => {});

  setTimeout(() => {
    if (scanning) $('skipBtn').classList.remove('hidden');
  }, SKIP_AFTER_MS);

  try {
    ocrWorker = await createReader();
  } catch (err) {
    console.error(err);
    // OCR could not load (offline / blocked CDN) — let them continue straight to AR.
    $('scanStatus').textContent = 'The reader could not load.';
    $('skipBtn').classList.remove('hidden');
    return;
  }

  $('scanStatus').textContent = 'Fit the card inside the frame';
  scanning = true;
  scanLoop();
}

async function createReader() {
  // tesseract.js is loaded with `defer`; wait for it if needed.
  for (let i = 0; i < 100 && !window.Tesseract; i++) await new Promise((r) => setTimeout(r, 100));
  if (!window.Tesseract) throw new Error('Tesseract failed to load');
  const worker = await window.Tesseract.createWorker('eng');
  await worker.setParameters({
    tessedit_pageseg_mode: '6', // a single block of text
    tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz ',
  });
  return worker;
}

const work = document.createElement('canvas');
const workCtx = work.getContext('2d', { willReadFrequently: true });

async function scanLoop() {
  const video = $('scanVideo');
  while (scanning) {
    if (video.readyState >= 2 && video.videoWidth) {
      grabFrame(video);
      try {
        const { data } = await ocrWorker.recognize(work);
        if (!scanning) break;
        const text = (data.text || '').replace(/\s+/g, ' ').trim();
        $('scanRead').textContent = text ? `reading: ${text.toUpperCase()}` : ' ';
        if (isCardText(text)) {
          scanning = false;
          return cardRecognised();
        }
      } catch (err) {
        console.warn('OCR frame failed', err);
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** Copy the part of the video that sits under the on-screen frame, cleaned up for OCR. */
function grabFrame(video) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const sw = window.innerWidth, sh = window.innerHeight;
  const frame = $('frame').getBoundingClientRect();

  // The video is drawn with object-fit: cover — map the frame rect back into video pixels.
  const scale = Math.max(sw / vw, sh / vh);
  const ox = (sw - vw * scale) / 2, oy = (sh - vh * scale) / 2;
  const pad = 0.08;
  let x = (frame.left - frame.width * pad - ox) / scale;
  let y = (frame.top - frame.height * pad - oy) / scale;
  let w = (frame.width * (1 + pad * 2)) / scale;
  let h = (frame.height * (1 + pad * 2)) / scale;
  x = Math.max(0, x); y = Math.max(0, y);
  w = Math.min(vw - x, w); h = Math.min(vh - y, h);

  const outW = 900;
  const outH = Math.round((outW * h) / w);
  work.width = outW;
  work.height = outH;
  workCtx.drawImage(video, x, y, w, h, 0, 0, outW, outH);

  // The card is light (white → red) text on a dark background.
  // Use the brightest channel so red letters count as "ink", threshold (Otsu), then invert
  // to dark-on-light, which is what the OCR engine reads best.
  const img = workCtx.getImageData(0, 0, outW, outH);
  const px = img.data;
  const hist = new Uint32Array(256);
  const lum = new Uint8Array(outW * outH);
  for (let i = 0, j = 0; i < px.length; i += 4, j++) {
    const v = Math.max(px[i], px[i + 1], px[i + 2]);
    lum[j] = v;
    hist[v]++;
  }
  const t = otsu(hist, lum.length);
  for (let i = 0, j = 0; i < px.length; i += 4, j++) {
    const v = lum[j] > t ? 0 : 255;
    px[i] = px[i + 1] = px[i + 2] = v;
    px[i + 3] = 255;
  }
  workCtx.putImageData(img, 0, 0);
}

function otsu(hist, total) {
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, threshold = 127;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best) { best = between; threshold = i; }
  }
  return threshold;
}

/** True when the OCR output contains MALAM or GHAIB (allowing one wrong letter). */
function isCardText(text) {
  const words = text.toUpperCase().replace(/[^A-Z]+/g, ' ').split(' ').filter((w) => w.length >= 4);
  const joined = words.join('');
  if (KEYWORDS.some((k) => joined.includes(k))) return true;
  return words.some((w) => KEYWORDS.some((k) => Math.abs(w.length - k.length) <= 1 && levenshtein(w, k) <= 1));
}

function levenshtein(a, b) {
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

function stopScan() {
  scanning = false;
  if (scanStream) scanStream.getTracks().forEach((t) => t.stop());
  scanStream = null;
  $('scanVideo').srcObject = null;
  if (ocrWorker) ocrWorker.terminate().catch(() => {});
  ocrWorker = null;
}

function cardRecognised() {
  $('frame').classList.add('locked');
  $('scanStatus').textContent = 'Got it.';
  navigator.vibrate?.(60);
  setTimeout(goToAR, 450);
}

function goToAR() {
  stopScan();
  history.replaceState(null, '', '#ar');
  show('found');
  setTimeout(openAR, 1300);
}

/* ---------------- Step 2: AR on top of the card ---------------- */

// X / home button: release the camera and go back to the menu without reloading.
async function closeAR() {
  stopScan();
  if (mindar) {
    try { await mindar.stop(); } catch (e) {}
    mindar = null; // reset the guard so openAR() can run again
  }
  $('arContainer').querySelectorAll('canvas, video').forEach((el) => el.remove());
  show('intro');
}

async function openAR() {
  show('ar');
  if (mindar) return;

  mindar = new MindARThree({
    container: $('arContainer'),
    imageTargetSrc: CARD_TARGET,
    uiLoading: 'no',
    uiScanning: 'no',
    uiError: 'no',
    filterMinCF: 0.0001, // smoothing: less jitter
    filterBeta: 0.001,
  });

  const { renderer, scene, camera } = mindar;
  // Narrow the field of view so tilting the phone doesn't squash the scene
  camera.fov = 35;
  camera.updateProjectionMatrix();
  // Ceiling light (#faf3c9, pale cream-yellow): directly above the scene, pointing straight down
  const key = new THREE.DirectionalLight(0xfaf3c9, 1.8);
  key.position.set(0, 1, 0.01);
  key.target.position.set(0, 0, 0);
  scene.add(key);
  scene.add(key.target);
  scene.add(new THREE.AmbientLight(0xffffff, 0.5));
  const anchor = mindar.addAnchor(0);
  const fx = buildEffects();
  anchor.group.add(fx.root);

  anchor.onTargetFound = () => {
    fx.reveal();
    $('arHint').classList.add('gone');
  };
  anchor.onTargetLost = () => {
    $('arHint').classList.remove('gone');
    $('arStatus').textContent = 'Point your camera at the card';
  };

  try {
    await mindar.start();
  } catch (err) {
    mindar = null;
    return fail(cameraErrorMessage(err));
  }
  $('arStatus').textContent = 'Point your camera at the card';

  const clock = new THREE.Clock();
  renderer.setAnimationLoop(() => {
    fx.update(clock.getDelta(), clock.elapsedTime);
    renderer.render(scene, camera);
  });
}

/** Everything that appears on the card. Units: card width = 1, origin = card centre. */
function buildEffects() {
  const root = new THREE.Group();
  const H = CARD_ASPECT;
  const ease = (t) => 1 - Math.pow(1 - Math.min(Math.max(t, 0), 1), 3);
  let revealAt = -1;
  let now = 0;

  // Red glow seeping out of the card
  const glow = new THREE.Mesh(
    new THREE.PlaneGeometry(1.5, 1.5 * H),
    new THREE.MeshBasicMaterial({
      map: radialTexture('rgba(220,20,30,0.9)', 'rgba(120,0,6,0)'),
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0,
    })
  );
  glow.position.z = 0.005;
  root.add(glow);

  // Glowing outline that "locks" onto the card edges
  const edge = new THREE.LineLoop(
    new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(-0.5, -H / 2, 0.01), new THREE.Vector3(0.5, -H / 2, 0.01),
      new THREE.Vector3(0.5, H / 2, 0.01), new THREE.Vector3(-0.5, H / 2, 0.01),
    ]),
    new THREE.LineBasicMaterial({ color: 0xff3a3a, transparent: true, opacity: 0 })
  );
  root.add(edge);

  // The Unity scene (AR build) rising out of the card
  const sceneHolder = new THREE.Group();
  // Match the Unity view: corner of the room faces the viewer (red wall to the left),
  // looking down into the room like the Unity 3/4 camera
  sceneHolder.rotation.y = 40 * Math.PI / 180; // 40°
  sceneHolder.rotation.x = 20 * Math.PI / 180; // +20° — positive tilts upward
  root.add(sceneHolder);
  let sceneMixer = null;
  new GLTFLoader().load('assets/scene.glb', (gltf) => {
    const model = gltf.scene;
    // Fit the scene to the card: scale so its largest dimension = 1.2 card-widths
    const box = new THREE.Box3().setFromObject(model);
    const size = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z) || 1;
    model.scale.setScalar(1.2 / maxDim);
    // Re-center on the origin after scaling
    const box2 = new THREE.Box3().setFromObject(model);
    const center = box2.getCenter(new THREE.Vector3());
    model.position.sub(center);
    // Unity's baked lighting doesn't export — self-illuminate every textured
    // material so the scene is visible no matter the lighting
    model.traverse((obj) => {
      if (obj.isMesh && obj.material && obj.material.map) {
        obj.material.emissiveMap = obj.material.map;
        obj.material.emissive = new THREE.Color(0.7, 0.7, 0.7);
      }
    });
    sceneHolder.add(model);
    if (gltf.animations.length > 0) {
      sceneMixer = new THREE.AnimationMixer(model);
      gltf.animations.forEach((clip) => sceneMixer.clipAction(clip).play());
    }
  }, undefined, (err) => console.error('scene.glb failed to load', err));

  // Embers drifting up off the card
  const EMBERS = 90;
  const pos = new Float32Array(EMBERS * 3);
  const vel = new Float32Array(EMBERS * 3);
  const resetEmber = (i, initial) => {
    pos[i * 3] = (Math.random() - 0.5) * 1.0;
    pos[i * 3 + 1] = (Math.random() - 0.5) * H;
    pos[i * 3 + 2] = initial ? Math.random() * 0.5 : 0.01;
    vel[i * 3] = (Math.random() - 0.5) * 0.04;
    vel[i * 3 + 1] = 0.03 + Math.random() * 0.08;
    vel[i * 3 + 2] = 0.05 + Math.random() * 0.12;
  };
  for (let i = 0; i < EMBERS; i++) resetEmber(i, true);
  const emberGeo = new THREE.BufferGeometry();
  emberGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const emberMat = new THREE.PointsMaterial({
    size: 0.03, map: radialTexture('rgba(255,170,140,1)', 'rgba(255,40,40,0)'),
    color: 0xff4a3a, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0,
  });
  root.add(new THREE.Points(emberGeo, emberMat));

  // Slow dark-red mist curling around the card
  const mistTex = radialTexture('rgba(120,8,14,0.55)', 'rgba(40,0,4,0)');
  const mists = [];
  for (let i = 0; i < 7; i++) {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(0.7, 0.7),
      new THREE.MeshBasicMaterial({ map: mistTex, transparent: true, depthWrite: false, opacity: 0 })
    );
    const a = (i / 7) * Math.PI * 2;
    m.userData = { a, r: 0.45 + Math.random() * 0.15, spin: (Math.random() - 0.5) * 0.4, z: 0.02 + i * 0.01 };
    root.add(m);
    mists.push(m);
  }

  return {
    root,
    reveal() { revealAt = now; },
    update(dt, t) {
      now = t;
      if (revealAt < 0) return;
      const k = t - revealAt;           // seconds since the card was found
      const appear = ease(k / 0.6);
      const rise = ease((k - 0.3) / 1.6);

      edge.material.opacity = appear * (0.55 + 0.35 * Math.sin(t * 3));
      glow.material.opacity = appear * (0.55 + 0.2 * Math.sin(t * 1.7));
      glow.scale.setScalar(1 + 0.04 * Math.sin(t * 1.3));

      // Scene scales in, then hovers above the card
      const bob = Math.sin(t * 1.6) * 0.015;
      sceneHolder.position.set(0, THREE.MathUtils.lerp(0, H / 2 + 0.2, rise) + bob * rise, THREE.MathUtils.lerp(0.01, 0.15, rise));
      sceneHolder.scale.setScalar(Math.max(0.001, ease((k - 0.2) / 0.8)));
      if (sceneMixer) sceneMixer.update(dt);

      emberMat.opacity = appear * 0.9;
      for (let i = 0; i < EMBERS; i++) {
        pos[i * 3] += vel[i * 3] * dt + Math.sin(t * 2 + i) * 0.0008;
        pos[i * 3 + 1] += vel[i * 3 + 1] * dt;
        pos[i * 3 + 2] += vel[i * 3 + 2] * dt;
        if (pos[i * 3 + 2] > 0.6 || pos[i * 3 + 1] > H) resetEmber(i, false);
      }
      emberGeo.attributes.position.needsUpdate = true;

      for (const m of mists) {
        const u = m.userData;
        const a = u.a + t * 0.12;
        m.position.set(Math.cos(a) * u.r, Math.sin(a) * u.r * H, u.z);
        m.rotation.z += u.spin * dt;
        m.material.opacity = appear * (0.5 + 0.2 * Math.sin(t + u.a));
      }
    },
  };
}

function radialTexture(inner, outer) {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grad.addColorStop(0, inner);
  grad.addColorStop(1, outer);
  g.fillStyle = grad;
  g.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// Arriving from a "#ar" link (e.g. after a refresh) — the intro button jumps straight into AR.
if (location.hash === '#ar') $('startBtn').lastChild.textContent = ' Open the AR';

// Auto-start: skip the intro and the OCR scan — the AR view detects the card itself.
openAR().catch((err) => fail(cameraErrorMessage(err)));
