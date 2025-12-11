///////////////////////////////////////////////////////////////
// THREE.JS AVATAR SETUP
///////////////////////////////////////////////////////////////
let scene, camera, renderer, avatar;
let clock = new THREE.Clock();

init();
animate();

// Your avatar has only: ["mouthOpen", "mouthSmile"]
const JAW_BLEND = "mouthOpen";

///////////////////////////////////////////////////////////////
// GLOBAL SPEECH CONTROLLER (Prevents ALL audio overlap)
///////////////////////////////////////////////////////////////
let speech = {
  audio: null,
  url: null,
  ctx: null,
  analyser: null,
  raf: null
};

// Active response ID
let activeResponseId = null;

// Buffer for PCM chunks
let audioChunks = [];

/**
 * HARD STOP — kills audio, lipsync, AudioContext, and closes the mouth.
 */
function stopAllSpeech() {
  console.log("⛔ HARD STOP: Killing previous speech");

  // Stop animation loop
  if (speech.raf) cancelAnimationFrame(speech.raf);
  speech.raf = null;

  // Stop HTML5 audio element
  if (speech.audio) {
    try { speech.audio.pause(); } catch {}
    speech.audio.src = "";
    speech.audio = null;
  }

  // Revoke old object URL
  if (speech.url) {
    URL.revokeObjectURL(speech.url);
    speech.url = null;
  }

  // Close AudioContext
  if (speech.ctx) {
    try { speech.ctx.close(); } catch {}
    speech.ctx = null;
  }

  // Reset audio buffer and current response
  audioChunks = [];
  activeResponseId = null;

  // Close avatar mouth
  if (avatar) {
    avatar.traverse((n) => {
      if (n.morphTargetInfluences) {
        for (let i = 0; i < n.morphTargetInfluences.length; i++) {
          n.morphTargetInfluences[i] = 0;
        }
      }
    });
  }
}

///////////////////////////////////////////////////////////////
// THREE.JS SCENE INIT
///////////////////////////////////////////////////////////////
function init() {
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0xf5f5f5);

  camera = new THREE.PerspectiveCamera(
    35,
    window.innerWidth / window.innerHeight,
    0.1,
    100
  );
  camera.position.set(0, 1.65, 1.7);

  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setSize(window.innerWidth, window.innerHeight);
  document.body.appendChild(renderer.domElement);

  // Lighting
  scene.add(new THREE.AmbientLight(0xffffff, 0.8));
  const key = new THREE.DirectionalLight(0xffffff, 1);
  key.position.set(2, 4, 3);
  scene.add(key);

  // Orbit controls
  const controls = new THREE.OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 1.5, 0);
  controls.update();

  // Load avatar
  const loader = new THREE.GLTFLoader();
  loader.load(
    "avatar.glb",
    (gltf) => {
      avatar = gltf.scene;
      scene.add(avatar);
      console.log("Avatar loaded");
    },
    undefined,
    (err) => console.error("GLB load error:", err)
  );

  window.addEventListener("resize", onResize);

  // Buttons
  document.getElementById("listenBtn").onclick = startListening;
  document.getElementById("stopBtn").onclick = () => {
    stopListening();
    stopAllSpeech();
  };
}

function onResize() {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
}

function animate() {
  requestAnimationFrame(animate);
  renderer.render(scene, camera);
}

///////////////////////////////////////////////////////////////
// OPENAI REALTIME (via your Node proxy)
///////////////////////////////////////////////////////////////
let openaiSocket = new WebSocket("ws://localhost:8080");

openaiSocket.onopen = () => {
  console.log("🟢 Connected to realtime proxy");

  openaiSocket.send(
    JSON.stringify({
      type: "session.update",
      session: {
        modalities: ["audio", "text"],
        voice: "alloy",
        output_audio_format: "pcm16",
        include_visemes: false, // using fake lipsync
      },
    })
  );
};

openaiSocket.onmessage = (event) => {
  const msg = JSON.parse(event.data);

  // New response created
  if (msg.type === "response.created") {
    activeResponseId = msg.response.id;
    audioChunks = [];
    return;
  }

  // Ignore ANY audio not matching our active response
  if (
    (msg.type === "response.audio.delta" ||
      msg.type === "response.audio.done") &&
    msg.response_id !== activeResponseId
  ) {
    return;
  }

  if (msg.type === "response.audio.delta") {
    const pcm = Uint8Array.from(atob(msg.delta), (c) => c.charCodeAt(0));
    audioChunks.push(pcm);
  }

  if (msg.type === "response.audio.done") {
    playBufferedAudio(audioChunks);
    audioChunks = [];
  }
};

///////////////////////////////////////////////////////////////
// MICROPHONE STREAMING + VAD
///////////////////////////////////////////////////////////////
let mediaStream = null;
let micProcessor = null;
let audioCtx = null;

let silenceTimer = null;
let isSpeaking = false;

const SILENCE_THRESHOLD = 0.015;
const SILENCE_DURATION = 900;

async function startListening() {
  console.log("🎤 Start Listening");

  stopAllSpeech(); // interrupt old speech

  audioCtx = new AudioContext({ sampleRate: 24000 });
  mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });

  const source = audioCtx.createMediaStreamSource(mediaStream);
  micProcessor = audioCtx.createScriptProcessor(2048, 1, 1);

  source.connect(micProcessor);
  micProcessor.connect(audioCtx.destination);

  micProcessor.onaudioprocess = (e) => {
    const pcm = e.inputBuffer.getChannelData(0);

    // Compute RMS
    let rms = Math.sqrt(pcm.reduce((s, v) => s + v * v, 0) / pcm.length);

    if (rms > SILENCE_THRESHOLD) {
      isSpeaking = true;
      if (silenceTimer) clearTimeout(silenceTimer);
    } else if (isSpeaking) {
      if (silenceTimer) clearTimeout(silenceTimer);
      silenceTimer = setTimeout(() => {
        console.log("🤫 Silence detected → sending to AI");
        stopListening();
        commitAndAsk();
      }, SILENCE_DURATION);
    }

    // Convert to PCM16
    const int16 = new Int16Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) int16[i] = pcm[i] * 32767;

    openaiSocket.send(
      JSON.stringify({
        type: "input_audio_buffer.append",
        audio: btoa(String.fromCharCode(...new Uint8Array(int16.buffer))),
      })
    );
  };
}

function stopListening() {
  console.log("🛑 Stop listening");

  if (micProcessor) {
    micProcessor.disconnect();
    micProcessor = null;
  }
  if (mediaStream) {
    mediaStream.getTracks().forEach((t) => t.stop());
    mediaStream = null;
  }
  if (audioCtx) {
    audioCtx.close();
    audioCtx = null;
  }
}

function commitAndAsk() {
  activeResponseId = null;
  audioChunks = [];

  openaiSocket.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
  openaiSocket.send(JSON.stringify({ type: "response.create" }));
}

///////////////////////////////////////////////////////////////
// PCM → WAV → PLAYBACK (FEEDS fakeLipSync)
///////////////////////////////////////////////////////////////
function playBufferedAudio(chunks) {
  stopAllSpeech(); // GUARANTEE no overlap

  if (!chunks.length) return;

  let total = chunks.reduce((s, c) => s + c.length, 0);
  let buffer = new Uint8Array(total);
  let offset = 0;

  chunks.forEach((c) => {
    buffer.set(c, offset);
    offset += c.length;
  });

  const wav = pcmToWav(buffer);
  const url = URL.createObjectURL(wav);

  startFakeLipSync(url);
}

function pcmToWav(pcmBytes) {
  const sampleRate = 24000;
  const numChannels = 1;
  const bits = 16;

  const blockAlign = (numChannels * bits) / 8;
  const byteRate = sampleRate * blockAlign;

  const buffer = new ArrayBuffer(44 + pcmBytes.length);
  const view = new DataView(buffer);

  function str(o, s) {
    for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i));
  }

  str(0, "RIFF");
  view.setUint32(4, 36 + pcmBytes.length, true);
  str(8, "WAVE");
  str(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bits, true);
  str(36, "data");
  view.setUint32(40, pcmBytes.length, true);

  new Uint8Array(buffer, 44).set(pcmBytes);

  return new Blob([buffer], { type: "audio/wav" });
}

///////////////////////////////////////////////////////////////
// FAKE LIP SYNC
///////////////////////////////////////////////////////////////
function startFakeLipSync(url) {
  stopAllSpeech(); // ALWAYS clear previous vocals

  const audio = new Audio(url);
  speech.audio = audio;
  speech.url = url;

  const ctx = new AudioContext();
  speech.ctx = ctx;

  const src = ctx.createMediaElementSource(audio);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;

  src.connect(analyser);
  analyser.connect(ctx.destination);

  speech.analyser = analyser;

  const data = new Uint8Array(analyser.frequencyBinCount);
  let mouthIndex = null;

  avatar?.traverse((node) => {
    if (node.morphTargetDictionary && node.morphTargetDictionary[JAW_BLEND] !== undefined) {
      mouthIndex = node.morphTargetDictionary[JAW_BLEND];
    }
  });

  function animateMouth() {
    if (!speech.audio || speech.audio.paused) return;

    analyser.getByteTimeDomainData(data);

    let sum = 0;
    for (let i = 0; i < data.length; i++) {
      const v = (data[i] - 128) / 128;
      sum += v * v;
    }
    const amp = Math.min(1, Math.sqrt(sum / data.length) * 6);

    avatar?.traverse((node) => {
      if (node.morphTargetInfluences && mouthIndex !== null) {
        node.morphTargetInfluences[mouthIndex] = amp;
      }
    });

    speech.raf = requestAnimationFrame(animateMouth);
  }

  audio.onended = () => stopAllSpeech();
  audio.play().then(() => animateMouth());
}

///////////////////////////////////////////////////////////////
// (Visemes disabled because gpt-realtime doesn't support them)
///////////////////////////////////////////////////////////////
function applyViseme(_) {}
