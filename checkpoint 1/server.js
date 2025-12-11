import WebSocket, { WebSocketServer } from "ws";
import dotenv from "dotenv";
dotenv.config();

const PORT = 8080;
const OPENAI_KEY = process.env.OPENAI_API_KEY;
const MODEL = "gpt-realtime";

const wss = new WebSocketServer({ port: PORT });
console.log("✅ Realtime proxy running on ws://localhost:" + PORT);

wss.on("connection", (browserSocket) => {
  console.log("🌐 Browser connected");

  // Connect to OpenAI Realtime
  const openaiSocket = new WebSocket(
    `wss://api.openai.com/v1/realtime?model=${MODEL}`,
    {
      headers: {
        "Authorization": `Bearer ${OPENAI_KEY}`,
        "OpenAI-Beta": "realtime=v1"
      }
    }
  );

  // WAIT UNTIL OPENAI SOCKET IS OPEN
  openaiSocket.on("open", () => {
    console.log("🔗 Connected to OpenAI realtime API");

    // Enable audio + visemes
    openaiSocket.send(JSON.stringify({
      type: "session.update",
      session: {
        modalities: ["audio", "text"],
        output_audio_format: "pcm16",
        voice: "alloy"
      }
    }));
  });

  // BROWSER → OPENAI
  browserSocket.on("message", (msg) => {
    if (openaiSocket.readyState === WebSocket.OPEN) {
      openaiSocket.send(msg.toString());
    } else {
      console.warn("⚠️ Tried to send before OpenAI WS open");
    }
  });

  // OPENAI → BROWSER
  openaiSocket.on("message", (data, isBinary) => {
    if (isBinary) {
      // Convert binary PCM to base64
      browserSocket.send(JSON.stringify({
        type: "response.audio.delta",
        delta: data.toString("base64")
      }));
    } else {
      // JSON (visemes, text, etc.)
      browserSocket.send(data.toString());
    }
  });

  // HANDLE CLOSES
  browserSocket.on("close", () => {
    console.log("❌ Browser closed");
    openaiSocket.close();
  });

  openaiSocket.on("close", () => {
    console.log("❌ OpenAI closed");
    browserSocket.close();
  });

  // ERRORS
  openaiSocket.on("error", (err) => {
    console.error("⚠️ OpenAI error:", err);
  });

  browserSocket.on("error", (err) => {
    console.error("⚠️ Browser WS error:", err);
  });
});
