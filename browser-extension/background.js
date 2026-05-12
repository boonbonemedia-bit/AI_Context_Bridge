const FRAME_COUNT = 18;
const FRAME_DELAY_MS = 180;
const ICON_SIZES = [16, 32, 48, 128];
const MAX_CAPTURED_IMAGE_BYTES = 80 * 1024 * 1024;
const MAX_INLINE_MESSAGE_IMAGE_BYTES = 5 * 1024 * 1024;

let frameIndex = 0;
let timerId = null;
const networkSessions = new Map();

function drawBridgeIcon(size, frame) {
  const canvas = new OffscreenCanvas(size, size);
  const context = canvas.getContext("2d");
  const scale = size / 128;
  const pulse = (Math.sin((frame / FRAME_COUNT) * Math.PI * 2) + 1) / 2;
  const orbX = 22 + pulse * 84;
  const orbY = 82 - Math.sin(pulse * Math.PI) * 46;

  context.scale(scale, scale);
  context.clearRect(0, 0, 128, 128);

  const background = context.createLinearGradient(0, 0, 128, 128);
  background.addColorStop(0, "#14382d");
  background.addColorStop(1, "#0e1f1d");
  roundRect(context, 0, 0, 128, 128, 28);
  context.fillStyle = background;
  context.fill();

  context.lineCap = "round";
  context.lineJoin = "round";

  const bridgeGradient = context.createLinearGradient(12, 84, 116, 84);
  bridgeGradient.addColorStop(0, "#7ff0a9");
  bridgeGradient.addColorStop(0.5, "#f4f7c5");
  bridgeGradient.addColorStop(1, "#7fd7ff");

  context.beginPath();
  context.moveTo(18, 82);
  context.bezierCurveTo(31, 50, 49, 36, 64, 36);
  context.bezierCurveTo(79, 36, 97, 50, 110, 82);
  context.strokeStyle = bridgeGradient;
  context.lineWidth = 10;
  context.stroke();

  context.beginPath();
  context.moveTo(22, 82);
  context.lineTo(106, 82);
  context.strokeStyle = "#ecfff2";
  context.lineWidth = 8;
  context.stroke();

  context.strokeStyle = "#7ff0a9";
  context.lineWidth = 5;
  [[34, 68], [49, 55], [64, 46], [79, 55], [94, 68]].forEach(([x, y]) => {
    context.beginPath();
    context.moveTo(x, 82);
    context.lineTo(x, y);
    context.stroke();
  });

  drawDot(context, 25, 82, 6, "#f4f7c5");
  drawDot(context, 64, 36, 6, "#f4f7c5");
  drawDot(context, 103, 82, 6, "#7fd7ff");

  context.globalAlpha = 0.22 + pulse * 0.28;
  context.beginPath();
  context.arc(orbX, orbY, 13, 0, Math.PI * 2);
  context.fillStyle = "#f4f7c5";
  context.fill();
  context.globalAlpha = 1;
  drawDot(context, orbX, orbY, 5, "#ffffff");

  context.beginPath();
  context.moveTo(42, 98);
  context.lineTo(86, 98);
  context.strokeStyle = "#39594f";
  context.lineWidth = 5;
  context.stroke();

  return context.getImageData(0, 0, size, size);
}

function drawDot(context, x, y, radius, color) {
  context.beginPath();
  context.arc(x, y, radius, 0, Math.PI * 2);
  context.fillStyle = color;
  context.fill();
}

function roundRect(context, x, y, width, height, radius) {
  context.beginPath();
  context.moveTo(x + radius, y);
  context.arcTo(x + width, y, x + width, y + height, radius);
  context.arcTo(x + width, y + height, x, y + height, radius);
  context.arcTo(x, y + height, x, y, radius);
  context.arcTo(x, y, x + width, y, radius);
  context.closePath();
}

function setAnimatedFrame() {
  const imageData = {};

  for (const size of ICON_SIZES) {
    imageData[size] = drawBridgeIcon(size, frameIndex);
  }

  chrome.action.setIcon({ imageData });
  frameIndex = (frameIndex + 1) % FRAME_COUNT;
}

function startAnimation() {
  if (typeof OffscreenCanvas === "undefined") return;
  if (timerId) return;
  setAnimatedFrame();
  timerId = setInterval(setAnimatedFrame, FRAME_DELAY_MS);
}

chrome.runtime.onInstalled.addListener(startAnimation);
chrome.runtime.onStartup.addListener(startAnimation);
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message && message.type === "AICB_PULSE_ICON") {
    startAnimation();
    return false;
  }

  if (message && message.type === "AICB_START_NETWORK_CAPTURE") {
    startNetworkCapture(message.tabId)
      .then((result) => sendResponse({ ok: true, result }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message && message.type === "AICB_STOP_NETWORK_CAPTURE") {
    stopNetworkCapture(message.tabId)
      .then((result) => sendResponse({ ok: true, result }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  return false;
});

if (chrome.debugger) {
  chrome.debugger.onEvent.addListener((source, method, params) => {
    if (!source || source.tabId == null) return;
    const session = networkSessions.get(source.tabId);
    if (!session) return;

    if (method === "Network.responseReceived") {
      const response = params.response || {};
      const mimeType = String(response.mimeType || "").toLowerCase();
      const url = response.url || "";
      const isImage = params.type === "Image" ||
        mimeType.startsWith("image/") ||
        /\.(png|jpe?g|webp|gif|bmp|svg|avif)(\?|#|$)/i.test(url);

      if (!isImage) return;

      session.requests.set(params.requestId, {
        requestId: params.requestId,
        url,
        mimeType: response.mimeType || "",
        status: response.status,
        headers: response.headers || {},
        encodedDataLength: response.encodedDataLength || 0,
        fromDiskCache: Boolean(response.fromDiskCache),
        fromServiceWorker: Boolean(response.fromServiceWorker),
        capturedAt: new Date().toISOString()
      });
    }

    if (method === "Network.loadingFinished") {
      captureRequestBody(source.tabId, params.requestId, params.encodedDataLength || 0);
    }
  });

  chrome.debugger.onDetach.addListener((source) => {
    if (source && source.tabId != null) {
      networkSessions.delete(source.tabId);
    }
  });
}

startAnimation();

async function startNetworkCapture(tabId) {
  if (tabId == null) throw new Error("No tab id provided.");
  if (!chrome.debugger) throw new Error("Debugger permission is not available.");

  if (networkSessions.has(tabId)) {
    await stopNetworkCapture(tabId).catch(() => {});
  }

  const debuggee = { tabId };
  await attachDebugger(debuggee);
  await chrome.debugger.sendCommand(debuggee, "Network.enable", {
    maxTotalBufferSize: 200000000,
    maxResourceBufferSize: 100000000
  });
  await chrome.debugger.sendCommand(debuggee, "Network.setCacheDisabled", { cacheDisabled: false }).catch(() => {});

  networkSessions.set(tabId, {
    debuggee,
    requests: new Map(),
    images: new Map(),
    startedAt: new Date().toISOString()
  });

  return { tabId, startedAt: networkSessions.get(tabId).startedAt };
}

async function attachDebugger(debuggee) {
  try {
    await chrome.debugger.attach(debuggee, "1.3");
  } catch (_error) {
    await chrome.debugger.attach(debuggee, "1.2");
  }
}

async function stopNetworkCapture(tabId) {
  const session = networkSessions.get(tabId);
  if (!session) return { tabId, images: [] };

  await delay(650);
  const images = Array.from(session.images.values())
    .sort((a, b) => (b.byteSize || 0) - (a.byteSize || 0))
    .map((image) => {
      if (!image.body || image.byteSize <= MAX_INLINE_MESSAGE_IMAGE_BYTES) return image;
      const copy = { ...image };
      delete copy.body;
      delete copy.base64Encoded;
      copy.bodyOmitted = true;
      return copy;
    });

  networkSessions.delete(tabId);
  await chrome.debugger.detach(session.debuggee).catch(() => {});

  return {
    tabId,
    startedAt: session.startedAt,
    stoppedAt: new Date().toISOString(),
    images
  };
}

async function captureRequestBody(tabId, requestId, encodedDataLength) {
  const session = networkSessions.get(tabId);
  if (!session) return;

  const request = session.requests.get(requestId);
  if (!request || session.images.has(requestId)) return;
  if (encodedDataLength > MAX_CAPTURED_IMAGE_BYTES) {
    session.images.set(requestId, {
      ...request,
      skipped: true,
      skipReason: "too-large",
      byteSize: encodedDataLength
    });
    return;
  }

  try {
    const bodyResult = await chrome.debugger.sendCommand(session.debuggee, "Network.getResponseBody", { requestId });
    const body = bodyResult.body || "";
    const base64Encoded = Boolean(bodyResult.base64Encoded);
    const byteSize = base64Encoded ? Math.round((body.length * 3) / 4) : new TextEncoder().encode(body).length;

    if (byteSize > MAX_CAPTURED_IMAGE_BYTES) {
      session.images.set(requestId, {
        ...request,
        skipped: true,
        skipReason: "too-large",
        byteSize
      });
      return;
    }

    session.images.set(requestId, {
      ...request,
      body,
      base64Encoded,
      byteSize,
      capturedBodyAt: new Date().toISOString()
    });
  } catch (error) {
    session.images.set(requestId, {
      ...request,
      error: error.message || String(error)
    });
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
