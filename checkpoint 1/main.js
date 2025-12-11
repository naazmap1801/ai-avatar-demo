/////////////////////////////////////////////////////////////
// THREE.JS AVATAR SETUP
/////////////////////////////////////////////////////////////
let scene, camera, renderer, avatar;
let clock = new THREE.Clock();

const visemeMap = {
  aa: "mouthOpen",
  ee: "mouthSmile",
  ih: "mouthOpen",
  oh: "mouthOpen",
  ou: "mouthOpen",
  F: "mouthSmile",
  L: "mouthSmile",
  D: "mouthSmile",
};

init();
animate();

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

  // Lights
  scene.add(new THREE.AmbientLight(0xffffff, 0.8));
  const key = new THREE.DirectionalLight(0xffffff, 1.0);
  key.position.set(2, 4, 3);
  scene.add(key);

  // Controls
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

      avatar.traverse((node) => {
        if (node.isMesh) {
          node.castShadow = true;
        }
      });

      console.log("Avatar loaded");
    },
    undefined,
    (err) => console.error("GLB load error:", err)
  );

  window.addEventListener("resize", onResize);

  document.getElementById("listenBtn").onclick = startListening;
  document.getElementById("stopBtn").onclick = stopListening;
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


/////////////////////////////////////////////////////////////
// OPENAI REALTIME WEBSOCKET → via your Node Proxy
/////////////////////////////////////////////////////////////
let openaiSocket = new WebSocket("ws://localhost:8080");

openaiSocket.onopen = () => {
  console.log("🟢 Connected to proxy");

  // Enable visemes & audio output
  openaiSocket.send(
    JSON.stringify({
      type: "session.update",
      session: {
        modalities: ["audio", "text"],
        output_audio_format: "pcm16",
        include_visemes: true,
        voice: "alloy",
      },
    })
  );
};

openaiSocket.onmessage = (event) => {
  let msg = JSON.parse(event.data);
  // console.log("WS:", msg.type, msg);

  if (msg.type === "response.viseme") {
    applyViseme(msg.viseme);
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


/////////////////////////////////////////////////////////////
// MICROPHONE STREAMING + AUTOMATIC VAD
/////////////////////////////////////////////////////////////
let mediaStream = null;
let micProcessor = null;
let audioCtx = null;

let silenceTimer = null;
let isSpeaking = false;

const SILENCE_THRESHOLD = 0.015;
const SILENCE_DURATION = 900;

let audioChunks = [];

async function startListening() {
  console.log("🎤 Start Listening");

  audioCtx = new AudioContext({ sampleRate: 24000 });
  mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });

  const source = audioCtx.createMediaStreamSource(mediaStream);
  micProcessor = audioCtx.createScriptProcessor(2048, 1, 1);

  source.connect(micProcessor);
  micProcessor.connect(audioCtx.destination);

  micProcessor.onaudioprocess = (e) => {
    const pcm = e.inputBuffer.getChannelData(0);

    // RMS loudness detection
    let rms =
      Math.sqrt(pcm.reduce((s, v) => s + v * v, 0) / pcm.length);

    if (rms > SILENCE_THRESHOLD) {
      isSpeaking = true;
      if (silenceTimer) clearTimeout(silenceTimer);
    } else {
      if (isSpeaking) {
        if (silenceTimer) clearTimeout(silenceTimer);
        silenceTimer = setTimeout(() => {
          console.log("🤫 Silence detected → sending to AI");
          stopListening();
          commitAndAsk();
        }, SILENCE_DURATION);
      }
    }

    // FLOAT32 → PCM16
    const int16 = new Int16Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) {
      int16[i] = pcm[i] * 32767;
    }

    openaiSocket.send(
      JSON.stringify({
        type: "input_audio_buffer.append",
        audio: btoa(
          String.fromCharCode(...new Uint8Array(int16.buffer))
        ),
      })
    );
  };
}

function stopListening() {
  console.log("🛑 Stop listening");

  if (micProcessor) micProcessor.disconnect();
  if (mediaStream) mediaStream.getTracks().forEach((t) => t.stop());
}

function commitAndAsk() {
  openaiSocket.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
  openaiSocket.send(JSON.stringify({ type: "response.create" }));
}


/////////////////////////////////////////////////////////////
// PCM → WAV → AUDIO PLAYBACK
/////////////////////////////////////////////////////////////
function playBufferedAudio(chunks) {
  let total = chunks.reduce((s, c) => s + c.length, 0);
  let buffer = new Uint8Array(total);

  let offset = 0;
  chunks.forEach((c) => {
    buffer.set(c, offset);
    offset += c.length;
  });

  let wavBlob = pcmToWav(buffer);
  let url = URL.createObjectURL(wavBlob);

  let audio = new Audio(url);
  audio.play();
}

function pcmToWav(pcmBytes) {
  const numChannels = 1;
  const sampleRate = 24000;
  const bits = 16;

  const blockAlign = (numChannels * bits) / 8;
  const byteRate = sampleRate * blockAlign;

  const buffer = new ArrayBuffer(44 + pcmBytes.byteLength);
  const view = new DataView(buffer);

  function writeStr(o, s) {
    for (let i = 0; i < s.length; i++) {
      view.setUint8(o + i, s.charCodeAt(i));
    }
  }

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + pcmBytes.length, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bits, true);
  writeStr(36, "data");
  view.setUint32(40, pcmBytes.length, true);

  new Uint8Array(buffer, 44).set(pcmBytes);

  return new Blob([buffer], { type: "audio/wav" });
}


/////////////////////////////////////////////////////////////
// APPLY VISEMES (LIP SYNC)
/////////////////////////////////////////////////////////////
function applyViseme(v) {
  if (!avatar) return;

  const blend = visemeMap[v];
  if (!blend) return;

  avatar.traverse((node) => {
    if (!node.morphTargetDictionary) return;

    const idx = node.morphTargetDictionary[blend];
    if (idx !== undefined) {
      node.morphTargetInfluences[idx] = 1;

      setTimeout(() => {
        node.morphTargetInfluences[idx] = 0;
      }, 120);
    }
  });
}
