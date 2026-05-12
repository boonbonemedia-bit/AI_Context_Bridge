const statusBadge = document.getElementById("statusBadge");
const exportButton = document.getElementById("exportButton");
const exportTextButton = document.getElementById("exportTextButton");
const exportImagesButton = document.getElementById("exportImagesButton");
const targetPlatform = document.getElementById("targetPlatform");
const importFile = document.getElementById("importFile");
const importIntoChatButton = document.getElementById("importIntoChatButton");
const copyPromptButton = document.getElementById("copyPromptButton");
const preview = document.getElementById("preview");
const promptPreview = document.getElementById("promptPreview");

let currentResumePrompt = "";
let currentImportPackage = null;
const MAX_SCREENSHOT_PAGES = 20;
const SCREENSHOT_DELAY_MS = 650;
const MAX_DETAIL_PAGES = 28;
const DETAIL_DELAY_MS = 450;
const MAX_ORIGINAL_IMAGES = 80;
const ORIGINAL_PREVIEW_WAIT_MS = 7000;
const MAX_ORIGINAL_SCAN_POSITIONS = 80;
const MAX_EXPORT_IMAGE_WIDTH = 1920;
const MAX_EXPORT_IMAGE_HEIGHT = 1080;
const MIN_REFERENCE_IMAGE_WIDTH = 180;
const MIN_REFERENCE_IMAGE_HEIGHT = 160;
const MIN_REFERENCE_IMAGE_AREA = 50000;
const MAX_CANDIDATES_PER_SCROLL = 16;
const MAX_FETCH_CANDIDATES = 8;
const MAX_LOADED_RESOURCE_GROUPS = 40;
const IMAGE_FETCH_TIMEOUT_MS = 20000;
const LOW_RES_REFERENCE_WIDTH = 640;
const LOW_RES_REFERENCE_HEIGHT = 360;

try {
  const wakeIcon = chrome.runtime.sendMessage({ type: "AICB_PULSE_ICON" });
  if (wakeIcon && typeof wakeIcon.catch === "function") wakeIcon.catch(() => {});
} catch (_error) {}

function setStatus(text) {
  statusBadge.textContent = text;
}

function slugify(value) {
  return String(value || "context")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 60) || "context";
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) throw new Error("No active tab found.");
  return tab;
}

async function ensureDebuggerPermission() {
  const permission = { permissions: ["debugger"] };
  const hasPermission = await chrome.permissions.contains(permission);
  if (hasPermission) return true;

  return chrome.permissions.request(permission);
}

async function startNetworkCapture(tabId) {
  const granted = await ensureDebuggerPermission();
  if (!granted) throw new Error("Original image capture needs Chrome debugger permission for this tab.");
  const response = await chrome.runtime.sendMessage({ type: "AICB_START_NETWORK_CAPTURE", tabId });
  if (!response || !response.ok) throw new Error(response && response.error ? response.error : "Could not start network capture.");
  return response.result;
}

async function stopNetworkCapture(tabId) {
  const response = await chrome.runtime.sendMessage({ type: "AICB_STOP_NETWORK_CAPTURE", tabId });
  if (!response || !response.ok) throw new Error(response && response.error ? response.error : "Could not stop network capture.");
  return response.result;
}

async function requestExtraction(tabId) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type: "AICB_EXTRACT" });
  } catch (_error) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content-script.js"]
    });
    return chrome.tabs.sendMessage(tabId, { type: "AICB_EXTRACT" });
  }
}

async function decodeCapsule(file) {
  const imported = await decodeCapsulePackage(file);
  return imported.capsule;
}

async function decodeCapsulePackage(file) {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);

  if (isZipBytes(bytes)) {
    const files = unzipStoredFiles(bytes);
    const manifest = files.get("manifest.json") || files.get("capsule.json") || files.get("context.json");
    if (!manifest) throw new Error("This .aictx package is missing manifest.json.");
    return {
      capsule: JSON.parse(new TextDecoder().decode(manifest)),
      files
    };
  }

  const tryText = async (blob) => JSON.parse(await blob.text());
  const sourceBlob = new Blob([buffer]);

  if ("DecompressionStream" in window) {
    try {
      const stream = sourceBlob.stream().pipeThrough(new DecompressionStream("gzip"));
      return {
        capsule: await tryText(await new Response(stream).blob()),
        files: new Map()
      };
    } catch (_error) {
      return {
        capsule: await tryText(sourceBlob),
        files: new Map()
      };
    }
  }

  return {
    capsule: await tryText(sourceBlob),
    files: new Map()
  };
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("Could not read image data."));
    reader.readAsDataURL(blob);
  });
}

async function blobToExportImageData(blob) {
  const objectUrl = URL.createObjectURL(blob);

  try {
    const image = await loadImage(objectUrl);
    const width = image.naturalWidth || image.width || 0;
    const height = image.naturalHeight || image.height || 0;
    const scale = Math.min(1, MAX_EXPORT_IMAGE_WIDTH / Math.max(1, width), MAX_EXPORT_IMAGE_HEIGHT / Math.max(1, height));

    if (scale < 1) {
      const nextWidth = Math.max(1, Math.round(width * scale));
      const nextHeight = Math.max(1, Math.round(height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = nextWidth;
      canvas.height = nextHeight;
      const context = canvas.getContext("2d");
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = "high";
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, nextWidth, nextHeight);
      context.drawImage(image, 0, 0, nextWidth, nextHeight);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.92);

      return {
        dataUrl,
        width: nextWidth,
        height: nextHeight,
        mimeType: "image/jpeg",
        byteSize: approximateDataUrlBytes(dataUrl),
        scaledFromWidth: width,
        scaledFromHeight: height,
        scaledTo1080p: true
      };
    }
  } finally {
    URL.revokeObjectURL(objectUrl);
  }

  const dataUrl = await blobToDataUrl(blob);
  const dimensions = await getImageDimensions(dataUrl);
  return {
    dataUrl,
    width: dimensions.width,
    height: dimensions.height,
    mimeType: blob.type || parseDataUrlMime(dataUrl),
    byteSize: blob.size || approximateDataUrlBytes(dataUrl)
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs || IMAGE_FETCH_TIMEOUT_MS);

  try {
    return await fetch(url, {
      ...(options || {}),
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeout);
  }
}

function withTimeout(promise, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error((label || "Operation") + " timed out.")), timeoutMs || IMAGE_FETCH_TIMEOUT_MS);
    Promise.resolve(promise).then((value) => {
      clearTimeout(timeout);
      resolve(value);
    }, (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

function parseDataUrlMime(dataUrl) {
  const match = /^data:([^;,]+)/.exec(dataUrl || "");
  return match ? match[1] : "application/octet-stream";
}

function approximateDataUrlBytes(dataUrl) {
  const base64 = String(dataUrl || "").split(",", 2)[1] || "";
  return Math.round((base64.length * 3) / 4);
}

function dataUrlToBytes(dataUrl) {
  const value = String(dataUrl || "");
  const comma = value.indexOf(",");
  if (comma === -1) return new Uint8Array();

  const meta = value.slice(0, comma);
  const payload = value.slice(comma + 1);

  if (meta.includes(";base64")) {
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }

  return new TextEncoder().encode(decodeURIComponent(payload));
}

function extensionFromMime(mimeType) {
  const normalized = String(mimeType || "").split(";", 1)[0].toLowerCase();
  if (normalized === "image/jpeg" || normalized === "image/jpg") return "jpg";
  if (normalized === "image/png") return "png";
  if (normalized === "image/gif") return "gif";
  if (normalized === "image/webp") return "webp";
  if (normalized === "image/svg+xml") return "svg";
  if (normalized === "image/bmp") return "bmp";
  return "bin";
}

function getCapsuleImages(capsule) {
  if (!capsule.assets) capsule.assets = {};
  if (!Array.isArray(capsule.assets.images)) {
    const transcript = Array.isArray(capsule.transcript) ? capsule.transcript : [];
    capsule.assets.images = transcript.flatMap((message) => Array.isArray(message.images) ? message.images : []);
  }

  return capsule.assets.images;
}

function imageAssetKey(image) {
  return image.url || image.src || image.dataUrl || image.id;
}

async function embedImageAsset(asset) {
  if (asset.dataUrl) {
    asset.mimeType = asset.mimeType || parseDataUrlMime(asset.dataUrl);
    asset.byteSize = asset.byteSize || approximateDataUrlBytes(asset.dataUrl);
    asset.embedStatus = "embedded";
    return asset;
  }

  const url = asset.url || asset.src;
  if (!url) {
    asset.embedStatus = "missing-url";
    return asset;
  }

  if (String(url).startsWith("data:")) {
    asset.dataUrl = String(url);
    asset.mimeType = parseDataUrlMime(asset.dataUrl);
    asset.byteSize = approximateDataUrlBytes(asset.dataUrl);
    asset.embedStatus = "embedded";
    return asset;
  }

  try {
    const response = await fetch(url, {
      credentials: "include",
      cache: "force-cache"
    });

    if (!response.ok) throw new Error("HTTP " + response.status);

    const blob = await response.blob();
    asset.dataUrl = await blobToDataUrl(blob);
    asset.mimeType = blob.type || parseDataUrlMime(asset.dataUrl);
    asset.byteSize = blob.size;
    asset.embeddedAt = new Date().toISOString();
    asset.embedStatus = "embedded";
  } catch (error) {
    asset.embedStatus = "failed";
    asset.embedError = error.message || String(error);
  }

  return asset;
}

async function embedCapsuleImages(capsule) {
  const images = getCapsuleImages(capsule);
  const byUrl = new Map();

  for (const image of images) {
    const key = imageAssetKey(image);
    if (!byUrl.has(key)) byUrl.set(key, image);
  }

  const uniqueImages = Array.from(byUrl.values());
  let embeddedCount = 0;

  for (let index = 0; index < uniqueImages.length; index += 1) {
    setStatus("Image " + (index + 1) + "/" + uniqueImages.length);
    await embedImageAsset(uniqueImages[index]);
    if (uniqueImages[index].embedStatus === "embedded") embeddedCount += 1;
  }

  const embeddedByKey = new Map(uniqueImages.map((image) => [imageAssetKey(image), image]));

  for (const image of images) {
    const key = imageAssetKey(image);
    const embedded = embeddedByKey.get(key);
    if (!embedded || embedded === image) continue;
    image.dataUrl = embedded.dataUrl;
    image.mimeType = embedded.mimeType;
    image.byteSize = embedded.byteSize;
    image.embeddedAt = embedded.embeddedAt;
    image.embedStatus = embedded.embedStatus;
    image.embedError = embedded.embedError;
  }

  if (!capsule.capture) capsule.capture = {};
  capsule.capture.imageCount = images.length;
  capsule.capture.embeddedImageCount = embeddedCount;
  capsule.capture.failedImageCount = images.filter((image) => image.embedStatus === "failed").length;

  assignImageFilePaths(images);
  capsule.handoff = appendImageHandoff(capsule.handoff, images);
  return capsule;
}

function assignImageFilePaths(images) {
  const usedPaths = new Set();

  for (const image of images) {
    if (image.embedStatus !== "embedded" || !image.dataUrl) continue;

    const extension = extensionFromMime(image.mimeType || parseDataUrlMime(image.dataUrl));
    const safeId = slugify(image.id || "image");
    let filePath = "images/" + safeId + "." + extension;
    let suffix = 2;

    while (usedPaths.has(filePath)) {
      filePath = "images/" + safeId + "-" + suffix + "." + extension;
      suffix += 1;
    }

    usedPaths.add(filePath);
    image.filePath = filePath;
  }
}

function appendImageHandoff(handoff, images) {
  if (!images.length) return handoff;

  const imageLines = images.slice(0, 20).map((image) => {
    const size = image.naturalWidth && image.naturalHeight
      ? image.naturalWidth + "x" + image.naturalHeight
      : image.width + "x" + image.height;
    const status = image.embedStatus || "referenced";
    const filePath = image.filePath ? ", file: " + image.filePath : "";
    const label = image.alt || image.title || image.nearbyText || "No label";
    return "- " + image.id + " (" + status + ", " + size + filePath + "): " + String(label).slice(0, 220);
  }).join("\n");

  return [
    handoff || "",
    "",
    "## Image Assets",
    "- Images captured: " + images.length,
    "- Images embedded in capsule: " + images.filter((image) => image.embedStatus === "embedded").length,
    "- Embedded image files live in the `images/` folder inside this `.aictx.zip` package.",
    imageLines
  ].join("\n");
}

function buildTranscriptMarkdown(capsule) {
  const transcript = Array.isArray(capsule.transcript) ? capsule.transcript : [];
  const parts = ["# Transcript", ""];

  for (const message of transcript) {
    parts.push("## " + String(message.role || "unknown").toUpperCase() + " " + String(message.id || ""));
    parts.push("");
    parts.push(String(message.text || "_No text_"));

    if (Array.isArray(message.images) && message.images.length) {
      parts.push("");
      parts.push("Images:");
      for (const image of message.images) {
        const label = image.alt || image.title || image.nearbyText || image.id;
        if (image.filePath) {
          parts.push("- ![" + markdownEscape(label).slice(0, 120) + "](" + image.filePath + ")");
        } else {
          parts.push("- " + image.id + " (" + (image.embedStatus || "referenced") + "): " + String(label).slice(0, 180));
        }
      }
    }

    if (Array.isArray(message.codeBlocks) && message.codeBlocks.length) {
      parts.push("");
      parts.push("Code blocks:");
      for (const codeBlock of message.codeBlocks) {
        parts.push("```");
        parts.push(codeBlock);
        parts.push("```");
      }
    }

    parts.push("");
  }

  return parts.join("\n");
}

function buildVisualIndexHtml(capsule) {
  const images = getCapsuleImages(capsule).filter((image) => image.filePath);
  const cards = images.map((image) => {
    const label = image.alt || image.title || image.nearbyText || image.id;
    return [
      "<section>",
      "<h2>" + htmlEscape(image.id) + "</h2>",
      "<img src=\"" + htmlEscape(image.filePath) + "\" alt=\"" + htmlEscape(label) + "\">",
      "<p><strong>File:</strong> " + htmlEscape(image.filePath) + "</p>",
      "<p><strong>Context:</strong> " + htmlEscape(label) + "</p>",
      "</section>"
    ].join("\n");
  }).join("\n");

  return [
    "<!doctype html>",
    "<html lang=\"en\">",
    "<head>",
    "<meta charset=\"utf-8\">",
    "<title>AI Context Bridge Visual Index</title>",
    "<style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:960px;margin:32px auto;padding:0 20px;line-height:1.5;color:#20231f}section{border:1px solid #ddd;border-radius:8px;padding:16px;margin:0 0 18px}img{max-width:100%;height:auto;border:1px solid #eee;border-radius:6px}h1,h2{line-height:1.2}</style>",
    "</head>",
    "<body>",
    "<h1>AI Context Bridge Visual Index</h1>",
    "<p>This file lists the real image files captured in the package.</p>",
    cards || "<p>No embedded image files were captured.</p>",
    "</body>",
    "</html>"
  ].join("\n");
}

function markdownEscape(value) {
  return String(value || "").replace(/[[\]()]/g, " ");
}

function htmlEscape(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildReadme(capsule) {
  return [
    "# AI Context Bridge Package",
    "",
    "Upload this `.aictx.zip` package to the destination AI tool.",
    "",
    "Important: this file is a ZIP-compatible package. If the AI tool says it cannot see images, unzip this file and upload `handoff.md` plus the files inside `images/` as regular image attachments.",
    "",
    "## Source",
    "- Platform: " + ((capsule.source && capsule.source.platformName) || "Unknown"),
    "- Title: " + ((capsule.source && capsule.source.title) || "Untitled"),
    "- Captured: " + (capsule.createdAt || "Unknown"),
    "",
    "## Files",
    "- `manifest.json`: structured capsule metadata",
    "- `handoff.md`: compressed continuation summary",
    "- `transcript.md`: readable transcript with image references",
    "- `visual-index.html`: visual index page that renders captured images",
    "- `transcript.json`: raw message data",
    "- `images/`: actual image files captured from the source chat"
  ].join("\n");
}

function sanitizeCapsuleForManifest(capsule) {
  const clone = JSON.parse(JSON.stringify(capsule));
  const images = getCapsuleImages(clone);

  for (const image of images) {
    delete image.dataUrl;
    delete image.src;
  }

  const transcript = Array.isArray(clone.transcript) ? clone.transcript : [];
  for (const message of transcript) {
    if (!Array.isArray(message.images)) continue;
    for (const image of message.images) {
      delete image.dataUrl;
      delete image.src;
    }
  }

  clone.package = {
    container: "zip",
    extension: ".aictx.zip",
    visualAssetsStoredAsFiles: true,
    imageFolder: "images/"
  };

  return clone;
}

function buildCapsulePackage(capsule) {
  const manifest = sanitizeCapsuleForManifest(capsule);
  const files = [
    {
      path: "README.md",
      data: buildReadme(manifest)
    },
    {
      path: "manifest.json",
      data: JSON.stringify(manifest, null, 2)
    },
    {
      path: "handoff.md",
      data: manifest.handoff || ""
    },
    {
      path: "transcript.md",
      data: buildTranscriptMarkdown(manifest)
    },
    {
      path: "visual-index.html",
      data: buildVisualIndexHtml(manifest)
    },
    {
      path: "transcript.json",
      data: JSON.stringify(manifest.transcript || [], null, 2)
    }
  ];

  for (const image of getCapsuleImages(capsule)) {
    if (image.embedStatus !== "embedded" || !image.dataUrl || !image.filePath) continue;
    files.push({
      path: image.filePath,
      data: dataUrlToBytes(image.dataUrl)
    });
  }

  return zipStoredFiles(files);
}

async function buildAictxBundle(capsule, originals) {
  const cleanOriginals = await prepareOriginalImagesForBundle(originals, MAX_ORIGINAL_IMAGES);
  assignOriginalImagePaths(cleanOriginals);

  const manifest = sanitizeBundleManifest(capsule, cleanOriginals);
  const files = [
    {
      path: "README.md",
      data: buildBundleReadme(manifest)
    },
    {
      path: "manifest.json",
      data: JSON.stringify(manifest, null, 2)
    },
    {
      path: "handoff.md",
      data: buildBundleHandoff(capsule, cleanOriginals)
    },
    {
      path: "transcript.md",
      data: buildTranscriptMarkdown(manifest)
    },
    {
      path: "image-inventory.md",
      data: buildImageInventory(cleanOriginals)
    },
    {
      path: "image-index.html",
      data: buildImageIndexHtml(cleanOriginals)
    },
    {
      path: "transcript.json",
      data: JSON.stringify(manifest.transcript || [], null, 2)
    }
  ];

  for (const image of cleanOriginals) {
    files.push({
      path: image.filePath,
      data: dataUrlToBytes(image.dataUrl)
    });
  }

  return zipStoredFiles(files);
}

function buildTextOnlyAictxBundle(capsule) {
  const manifest = sanitizeTextOnlyManifest(capsule);
  const files = [
    {
      path: "README.md",
      data: buildTextOnlyReadme(manifest)
    },
    {
      path: "manifest.json",
      data: JSON.stringify(manifest, null, 2)
    },
    {
      path: "handoff.md",
      data: manifest.handoff || ""
    },
    {
      path: "transcript.md",
      data: buildTranscriptMarkdown(manifest)
    },
    {
      path: "transcript.json",
      data: JSON.stringify(manifest.transcript || [], null, 2)
    }
  ];

  return zipStoredFiles(files);
}

function sanitizeTextOnlyManifest(capsule) {
  const manifest = JSON.parse(JSON.stringify(capsule));
  delete manifest.visualScreenshots;
  delete manifest.visualDetails;
  const images = getCapsuleImages(manifest);
  for (const image of images) {
    delete image.dataUrl;
    delete image.src;
  }
  const transcript = Array.isArray(manifest.transcript) ? manifest.transcript : [];
  for (const message of transcript) {
    if (!Array.isArray(message.images)) continue;
    for (const image of message.images) {
      delete image.dataUrl;
      delete image.src;
    }
  }
  manifest.originalImages = [];
  manifest.capture = manifest.capture || {};
  manifest.capture.originalImageCount = 0;
  manifest.capture.networkImageCount = 0;
  manifest.capture.loadedResourceImageCount = 0;
  manifest.capture.transcriptFetchedImageCount = 0;
  manifest.capture.visualDetailCount = 0;
  manifest.capture.renderedScreenshotCount = 0;
  manifest.imageDiagnostics = {
    textOnlyExport: true,
    transcriptImageReferenceCount: getTranscriptImageReferences(manifest).length,
    capturedImageSourceKeys: [],
    missingImageSourceKeys: [],
    lowResolutionOriginals: []
  };
  manifest.package = {
    container: "zip",
    extension: ".aictx",
    visualAssetsStoredAsFiles: false,
    primaryImportMode: "handoff-only"
  };
  return manifest;
}

function sanitizeBundleManifest(capsule, originals) {
  const manifest = JSON.parse(JSON.stringify(capsule));
  delete manifest.visualScreenshots;
  delete manifest.visualDetails;
  const diagnostics = buildImageDiagnostics(manifest, originals);
  manifest.originalImages = originals.map((image) => ({
    id: image.id,
    label: image.label,
    url: image.url,
    filePath: image.filePath,
    width: image.width,
    height: image.height,
    scaledFromWidth: image.scaledFromWidth,
    scaledFromHeight: image.scaledFromHeight,
    scaledTo1080p: Boolean(image.scaledTo1080p),
    mimeType: image.mimeType,
    byteSize: image.byteSize,
    source: image.source,
    sourceKey: image.sourceKey,
    contentHash: image.contentHash,
    thumbnailWidth: image.thumbnailWidth,
    thumbnailHeight: image.thumbnailHeight
  }));
  manifest.capture = manifest.capture || {};
  manifest.capture.originalImageCount = originals.length;
  manifest.capture.transcriptImageReferenceCount = diagnostics.transcriptImageReferenceCount;
  manifest.capture.loadedImageResourceCount = diagnostics.loadedImageResourceCount;
  manifest.capture.missingImageSourceCount = diagnostics.missingImageSourceKeys.length;
  manifest.capture.lowResolutionOriginalCount = diagnostics.lowResolutionOriginals.length;
  manifest.capture.visualDetailCount = 0;
  manifest.capture.renderedScreenshotCount = 0;
  manifest.imageDiagnostics = diagnostics;
  manifest.package = {
    container: "zip",
    extension: ".aictx",
    visualAssetsStoredAsFiles: true,
    imageFolder: "images/",
    primaryImportMode: "unpack-and-upload-images"
  };
  return manifest;
}

function buildImageDiagnostics(capsule, originals) {
  const transcriptRefs = getTranscriptImageReferences(capsule);
  const loadedResources = getLoadedImageResources(capsule);
  const originalKeys = new Set(originals.map((image) => image.sourceKey).filter(Boolean));
  const missingImageSourceKeys = Array.from(new Set(
    transcriptRefs
      .map((ref) => ref.sourceKey)
      .filter(Boolean)
      .filter((key) => !originalKeys.has(key))
  ));
  const lowResolutionOriginals = originals
    .filter((image) => isLowResolutionReference(image))
    .map((image) => ({
      id: image.id,
      filePath: image.filePath,
      sourceKey: image.sourceKey,
      width: image.width,
      height: image.height,
      url: image.url
    }));

  return {
    transcriptImageReferenceCount: transcriptRefs.length,
    loadedImageResourceCount: loadedResources.length,
    transcriptImageSourceKeys: Array.from(new Set(transcriptRefs.map((ref) => ref.sourceKey).filter(Boolean))),
    loadedImageSourceKeys: Array.from(new Set(loadedResources.map((resource) => extractBlobSourceId(resource.url)).filter(Boolean))),
    capturedImageSourceKeys: Array.from(originalKeys),
    missingImageSourceKeys,
    lowResolutionOriginals
  };
}

function getTranscriptImageReferences(capsule) {
  const transcript = Array.isArray(capsule.transcript) ? capsule.transcript : [];
  const loadedUrlsBySourceKey = getLoadedImageUrlsBySourceKey(capsule);
  const refs = [];

  for (const message of transcript) {
    for (const image of Array.isArray(message.images) ? message.images : []) {
      const url = image.url || image.src || image.dataUrl || "";
      const initialCandidateUrls = [
        url,
        image.src,
        ...(Array.isArray(image.candidateUrls) ? image.candidateUrls : [])
      ].filter(Boolean);
      const sourceKey = initialCandidateUrls.map((item) => extractBlobSourceId(item)).find(Boolean) || "";
      const candidateUrls = [
        ...initialCandidateUrls,
        ...(sourceKey ? (loadedUrlsBySourceKey.get(sourceKey) || []) : [])
      ]
        .filter(Boolean)
        .filter((item, index, list) => list.indexOf(item) === index)
        .sort((a, b) => imageResourcePreferenceScore(b) - imageResourcePreferenceScore(a));
      refs.push({
        messageId: message.id,
        imageId: image.id,
        url,
        candidateUrls,
        width: image.width,
        height: image.height,
        sourceKey,
        nearbyText: image.nearbyText || message.text || ""
      });
    }
  }

  return refs;
}

function getLoadedImageUrlsBySourceKey(capsule) {
  const bySourceKey = new Map();

  for (const resource of getLoadedImageResources(capsule)) {
    const sourceKey = extractBlobSourceId(resource.url);
    if (!sourceKey) continue;
    if (!bySourceKey.has(sourceKey)) bySourceKey.set(sourceKey, []);
    const urls = bySourceKey.get(sourceKey);
    if (!urls.includes(resource.url)) urls.push(resource.url);
  }

  for (const urls of bySourceKey.values()) {
    urls.sort((a, b) => imageResourcePreferenceScore(b) - imageResourcePreferenceScore(a));
  }

  return bySourceKey;
}

function isLowResolutionReference(image) {
  return (image.width || 0) < LOW_RES_REFERENCE_WIDTH || (image.height || 0) < LOW_RES_REFERENCE_HEIGHT;
}

function assignOriginalImagePaths(images) {
  const used = new Set();

  images.forEach((image, index) => {
    const extension = extensionFromMime(image.mimeType || parseDataUrlMime(image.dataUrl));
    const base = slugify(image.id || "original-" + (index + 1)) || "original-" + (index + 1);
    let path = "images/" + base + "." + extension;
    let suffix = 2;

    while (used.has(path)) {
      path = "images/" + base + "-" + suffix + "." + extension;
      suffix += 1;
    }

    used.add(path);
    image.filePath = path;
  });
}

async function prepareOriginalImagesForBundle(images, limit) {
  const filtered = images
    .filter((image) => image && image.dataUrl)
    .filter((image) => !isLikelyUiImage(image));
  const deduped = await dedupeOriginalImages(filtered);
  const downscaled = [];

  for (const image of deduped
    .sort((a, b) => imageQualityScore(b) - imageQualityScore(a))
    .slice(0, limit)) {
    downscaled.push(await downscaleImageIfNeeded(image));
  }

  return downscaled.sort((a, b) => imageQualityScore(b) - imageQualityScore(a));
}

async function dedupeOriginalImages(images) {
  const byKey = new Map();

  for (const image of images.filter((item) => item && item.dataUrl)) {
    const contentHash = await hashDataUrl(image.dataUrl);
    const sourceKey = imageSourceKey(image);
    const key = sourceKey || contentHash || [
      normalizeImageUrlForDedupe(image.url),
      image.width,
      image.height,
      image.byteSize || approximateDataUrlBytes(image.dataUrl)
    ].join("|");
    const existing = byKey.get(key);
    const withMeta = {
      ...image,
      contentHash,
      sourceKey
    };

    if (!existing || imageQualityScore(withMeta) > imageQualityScore(existing)) {
      byKey.set(key, withMeta);
    }
  }

  return Array.from(byKey.values());
}

function imageQualityScore(image) {
  const area = (image.width || 0) * (image.height || 0);
  const sourceBonus = String(image.source || "").includes("debugger") ? 500000 : 0;
  const byteBonus = Math.min(image.byteSize || approximateDataUrlBytes(image.dataUrl), 5 * 1024 * 1024) / 16;
  return area + sourceBonus + byteBonus;
}

function isLikelyUiImage(image) {
  const width = image.width || 0;
  const height = image.height || 0;
  const area = width * height;
  const url = String(image.url || "").toLowerCase();
  const label = String(image.label || "").toLowerCase();

  if (width < MIN_REFERENCE_IMAGE_WIDTH || height < MIN_REFERENCE_IMAGE_HEIGHT || area < MIN_REFERENCE_IMAGE_AREA) return true;

  const uiPattern = /(avatar|favicon|emoji|sprite|icon|logo|brand|moonshot|kimi-avatar|profile)/i;
  if (uiPattern.test(url) || uiPattern.test(label)) {
    return width < 640 || height < 640;
  }

  return false;
}

function isLikelyUiResourceUrl(url) {
  const value = String(url || "").toLowerCase();
  if (!value) return true;
  if (/avatar|favicon|emoji|sprite|icon|logo|brand|profile/.test(value)) return true;
  return !(/\.(png|jpe?g|webp|gif|bmp|svg|avif)([?#]|$)/i.test(value) ||
    /kimi-fs[/]files[/]blob/i.test(value) ||
    /\/apiv2-files\/sign-obj\//i.test(value));
}

function imageSourceKey(image) {
  const values = [
    image.url,
    image.label
  ].filter(Boolean);

  for (const value of values) {
    const key = extractBlobSourceId(value);
    if (key) return key;
  }

  return "";
}

function extractBlobSourceId(value) {
  let text = String(value || "");

  for (let index = 0; index < 3; index += 1) {
    try {
      const decoded = decodeURIComponent(text);
      if (decoded === text) break;
      text = decoded;
    } catch (_error) {
      break;
    }
  }

  const blobMatch = /(?:^|[/])blob[/]([a-f0-9]{16,64})(?:[/?#]|$)/i.exec(text);
  if (blobMatch) return "blob:" + blobMatch[1].toLowerCase();

  const kimiBlobMatch = /kimi-fs[/]files[/]blob[/]([a-f0-9]{16,64})(?:[/?#]|$)/i.exec(text);
  if (kimiBlobMatch) return "blob:" + kimiBlobMatch[1].toLowerCase();

  const hashMatch = /([a-f0-9]{32,64})(?:\.(?:png|jpe?g|webp|gif|avif))?(?:[/?#]|$)/i.exec(text);
  if (hashMatch) return "hash:" + hashMatch[1].toLowerCase();

  return "";
}

async function hashDataUrl(dataUrl) {
  try {
    const bytes = dataUrlToBytes(dataUrl);
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(hash)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch (_error) {
    return "";
  }
}

async function downscaleImageIfNeeded(image) {
  const width = image.width || 0;
  const height = image.height || 0;
  const scale = Math.min(1, MAX_EXPORT_IMAGE_WIDTH / Math.max(1, width), MAX_EXPORT_IMAGE_HEIGHT / Math.max(1, height));

  if (scale >= 1) return image;

  const nextWidth = Math.max(1, Math.round(width * scale));
  const nextHeight = Math.max(1, Math.round(height * scale));
  const loaded = await loadImage(image.dataUrl);
  const canvas = document.createElement("canvas");
  canvas.width = nextWidth;
  canvas.height = nextHeight;
  const context = canvas.getContext("2d");
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, nextWidth, nextHeight);
  context.drawImage(loaded, 0, 0, nextWidth, nextHeight);
  const dataUrl = canvas.toDataURL("image/jpeg", 0.92);

  return {
    ...image,
    dataUrl,
    width: nextWidth,
    height: nextHeight,
    mimeType: "image/jpeg",
    byteSize: approximateDataUrlBytes(dataUrl),
    scaledFromWidth: width,
    scaledFromHeight: height,
    scaledTo1080p: true
  };
}

function normalizeImageUrlForDedupe(url) {
  try {
    const parsed = new URL(String(url || ""));
    ["w", "width", "h", "height", "q", "quality", "format"].forEach((key) => parsed.searchParams.delete(key));
    return parsed.href;
  } catch (_error) {
    return String(url || "");
  }
}

function buildBundleReadme(manifest) {
  return [
    "# AI Context Bridge Bundle",
    "",
    "This `.aictx` file is a ZIP-compatible context bundle.",
    "",
    "The important visual files are in `images/`. A destination importer should unpack this file and upload each image as a native image attachment, then insert `handoff.md` as the message context.",
    "",
    "## Source",
    "- Platform: " + ((manifest.source && manifest.source.platformName) || "Unknown"),
    "- Title: " + ((manifest.source && manifest.source.title) || "Untitled"),
    "- URL: " + ((manifest.source && manifest.source.url) || "Unknown"),
    "- Captured: " + (manifest.createdAt || "Unknown"),
    "",
    "## Contents",
    "- `handoff.md`: continuation context",
    "- `transcript.md`: readable transcript",
    "- `manifest.json`: structured metadata",
    "- `image-inventory.md`: image dimensions and filenames",
    "- `images/`: original image files captured from opened chat attachments"
  ].join("\n");
}

function buildTextOnlyReadme(manifest) {
  return [
    "# AI Context Bridge Text Bundle",
    "",
    "This `.aictx` file is a ZIP-compatible text-only context bundle.",
    "",
    "It contains the handoff and transcript, but no native image files. Use `Export with images` when visual references must travel with the context.",
    "",
    "## Source",
    "- Platform: " + ((manifest.source && manifest.source.platformName) || "Unknown"),
    "- Title: " + ((manifest.source && manifest.source.title) || "Untitled"),
    "- URL: " + ((manifest.source && manifest.source.url) || "Unknown"),
    "- Captured: " + (manifest.createdAt || "Unknown"),
    "",
    "## Contents",
    "- `handoff.md`: continuation context",
    "- `transcript.md`: readable transcript",
    "- `manifest.json`: structured metadata",
    "- `transcript.json`: raw message data"
  ].join("\n");
}

function buildBundleHandoff(capsule, originals) {
  const diagnostics = buildImageDiagnostics(capsule, originals);
  return [
    capsule.handoff || "# AI Context Bridge Handoff",
    "",
    "## Original Image Attachments",
    "- Original images captured: " + originals.length,
    "- Images are stored as real files under `images/` in this bundle.",
    "- On import, upload these files as native image attachments before/with this handoff text.",
    buildImageDiagnosticsMarkdown(diagnostics),
    "",
    buildImageInventory(originals)
  ].filter(Boolean).join("\n");
}

function buildImageDiagnosticsMarkdown(diagnostics) {
  const lines = [];
  if (diagnostics.transcriptImageReferenceCount) {
    lines.push("- Transcript image references found: " + diagnostics.transcriptImageReferenceCount);
  }
  if (diagnostics.loadedImageResourceCount) {
    lines.push("- Loaded browser image resources checked: " + diagnostics.loadedImageResourceCount);
  }
  if (diagnostics.missingImageSourceKeys.length) {
    lines.push("- Warning: missing image source IDs: " + diagnostics.missingImageSourceKeys.join(", "));
  }
  if (diagnostics.lowResolutionOriginals.length) {
    lines.push("- Warning: low-resolution image files remain: " + diagnostics.lowResolutionOriginals.map((image) => image.filePath || image.id).join(", "));
  }

  return lines.length ? lines.join("\n") : "";
}

function buildImageInventory(images) {
  if (!images.length) return "No original images were captured.";

  return images.map((image, index) => {
    return [
      "### Image " + (index + 1) + ": " + image.id,
      "- File: `" + image.filePath + "`",
      "- Size: " + image.width + "x" + image.height,
      image.scaledTo1080p ? "- Scaled from: " + image.scaledFromWidth + "x" + image.scaledFromHeight : "",
      "- MIME: " + (image.mimeType || "unknown"),
      "- Bytes: " + (image.byteSize || approximateDataUrlBytes(image.dataUrl)),
      "- Source: " + (image.source || "unknown"),
      "- Label: " + (image.label || "No label"),
      "- URL: " + (image.url || "not available")
    ].filter(Boolean).join("\n");
  }).join("\n\n");
}

function buildImageIndexHtml(images) {
  const cards = images.map((image) => {
    return [
      "<section>",
      "<h2>" + htmlEscape(image.id) + "</h2>",
      "<img src=\"" + htmlEscape(image.filePath) + "\" alt=\"" + htmlEscape(image.label || image.id) + "\">",
      "<p><strong>File:</strong> " + htmlEscape(image.filePath) + "</p>",
      "<p><strong>Size:</strong> " + htmlEscape(image.width + "x" + image.height) + "</p>",
      "<p><strong>Source:</strong> " + htmlEscape(image.source || "unknown") + "</p>",
      "</section>"
    ].join("\n");
  }).join("\n");

  return [
    "<!doctype html>",
    "<html lang=\"en\">",
    "<head><meta charset=\"utf-8\"><title>AI Context Bridge Image Index</title>",
    "<style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:1100px;margin:32px auto;padding:0 20px;line-height:1.45;color:#20231f}section{border:1px solid #ddd;border-radius:8px;padding:16px;margin:0 0 18px}img{max-width:100%;height:auto;border:1px solid #eee;border-radius:6px}</style></head>",
    "<body><h1>AI Context Bridge Image Index</h1>",
    cards || "<p>No images captured.</p>",
    "</body></html>"
  ].join("\n");
}

async function collectRenderedScreenshots(tab) {
  await runVisualCaptureScript(tab.id, "prepare", null);
  await delay(900);
  const initial = await runVisualCaptureScript(tab.id, "measure", null);
  const maxScroll = Math.max(0, initial.scrollHeight - initial.clientHeight);
  const step = Math.max(320, Math.floor(initial.clientHeight * 0.82));
  let positions = [0];

  if (maxScroll > 0) {
    positions = [];
    for (let position = 0; position < maxScroll; position += step) {
      positions.push(position);
    }
    positions.push(maxScroll);
  }

  positions = uniqueNumbers(positions);
  if (positions.length > MAX_SCREENSHOT_PAGES) {
    positions = sampleNumbers(positions, MAX_SCREENSHOT_PAGES);
  }

  const screenshots = [];

  try {
    for (let index = 0; index < positions.length; index += 1) {
      setStatus("Screen " + (index + 1) + "/" + positions.length);
      const info = await runVisualCaptureScript(tab.id, "scroll", positions[index]);
      await delay(SCREENSHOT_DELAY_MS);
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
        format: "jpeg",
        quality: 86
      });
      const dimensions = await getImageDimensions(dataUrl);

      screenshots.push({
        id: "screen_" + String(index + 1).padStart(3, "0"),
        dataUrl,
        width: dimensions.width,
        height: dimensions.height,
        scrollTop: info.scrollTop,
        scrollHeight: info.scrollHeight,
        clientHeight: info.clientHeight,
        capturedAt: new Date().toISOString()
      });
    }
  } finally {
    await runVisualCaptureScript(tab.id, "restore", initial.originalScrollTop).catch(() => {});
  }

  return screenshots;
}

async function runVisualCaptureScript(tabId, mode, position) {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [mode, position],
    func: (captureMode, capturePosition) => {
      function visibleArea(element) {
        const rect = element.getBoundingClientRect();
        const width = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
        const height = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
        return width * height;
      }

      function findTarget() {
        if (window.__aicbCaptureTarget && document.contains(window.__aicbCaptureTarget)) {
          return window.__aicbCaptureTarget;
        }

        const doc = document.scrollingElement || document.documentElement;
        let best = doc;
        let bestScore = Math.max(1, doc.scrollHeight - doc.clientHeight) * window.innerWidth * window.innerHeight;
        const elements = Array.from(document.querySelectorAll("main, [role='main'], [class*='chat'], [class*='conversation'], [class*='message'], div, section"));

        for (const element of elements) {
          const style = window.getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          const scrollable = element.scrollHeight > element.clientHeight + 240;
          const overflowLooksScrollable = /(auto|scroll|overlay)/.test(style.overflowY);
          const enoughSurface = rect.width > 280 && rect.height > window.innerHeight * 0.35;
          if (!scrollable || !enoughSurface || style.display === "none" || style.visibility === "hidden") continue;

          const score = (element.scrollHeight - element.clientHeight) * Math.max(visibleArea(element), 1) * (overflowLooksScrollable ? 1.35 : 1);
          if (score > bestScore) {
            best = element;
            bestScore = score;
          }
        }

        window.__aicbCaptureTarget = best;
        return best;
      }

      const target = findTarget();
      const isDocument = target === document.scrollingElement || target === document.documentElement || target === document.body;

      if (window.__aicbOriginalScrollTop == null) {
        window.__aicbOriginalScrollTop = isDocument ? window.scrollY : target.scrollTop;
      }

      if (captureMode === "restore") {
        const restoreTop = Number(capturePosition || 0);
        if (isDocument) window.scrollTo(0, restoreTop);
        else target.scrollTop = restoreTop;
      }

      if (captureMode === "prepare") {
        if (isDocument) window.scrollTo(0, 0);
        else target.scrollTop = 0;
      }

      if (captureMode === "scroll") {
        const nextTop = Number(capturePosition || 0);
        if (isDocument) window.scrollTo(0, nextTop);
        else target.scrollTop = nextTop;
      }

      return {
        scrollTop: isDocument ? window.scrollY : target.scrollTop,
        originalScrollTop: window.__aicbOriginalScrollTop || 0,
        scrollHeight: isDocument ? Math.max(document.documentElement.scrollHeight, document.body.scrollHeight) : target.scrollHeight,
        clientHeight: isDocument ? window.innerHeight : target.clientHeight,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight
      };
    }
  });

  return result.result;
}

function uniqueNumbers(values) {
  return Array.from(new Set(values.map((value) => Math.max(0, Math.round(value))))).sort((a, b) => a - b);
}

function sampleNumbers(values, limit) {
  if (values.length <= limit) return values;
  const sampled = [];
  const lastIndex = values.length - 1;

  for (let index = 0; index < limit; index += 1) {
    const sourceIndex = Math.round((index / (limit - 1)) * lastIndex);
    sampled.push(values[sourceIndex]);
  }

  return uniqueNumbers(sampled);
}

function getImageDimensions(dataUrl) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve({ width: image.naturalWidth || image.width, height: image.naturalHeight || image.height });
    image.onerror = () => reject(new Error("Could not read screenshot dimensions."));
    image.src = dataUrl;
  });
}

async function collectVisualDetails(tab) {
  const initial = await runVisualCaptureScript(tab.id, "measure", null);
  const maxScroll = Math.max(0, initial.scrollHeight - initial.clientHeight);
  const step = Math.max(280, Math.floor(initial.clientHeight * 0.7));
  let positions = [initial.scrollTop || 0];
  const seen = new Set();
  const details = [];

  if (maxScroll > 0) {
    positions = [];
    for (let position = 0; position < maxScroll; position += step) {
      positions.push(position);
    }
    positions.push(maxScroll);
  }

  positions = uniqueNumbers(positions);
  if (positions.length > MAX_ORIGINAL_SCAN_POSITIONS) {
    positions = sampleNumbers(positions, MAX_ORIGINAL_SCAN_POSITIONS);
  }

  try {
    for (let scrollIndex = 0; scrollIndex < positions.length; scrollIndex += 1) {
      await runVisualCaptureScript(tab.id, "scroll", positions[scrollIndex]);
      await delay(DETAIL_DELAY_MS);
      const discovered = await runVisualDetailScript(tab.id, "list", null);
      const candidates = discovered
        .filter((candidate) => candidate.area >= 1200)
        .sort((a, b) => b.score - a.score)
        .slice(0, 8);

      for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates[index];
        const key = [candidate.kind, candidate.label, candidate.width, candidate.height, Math.round(candidate.area / 1000)].join("|");
        if (seen.has(key)) continue;
        seen.add(key);
        setStatus("Detail " + (details.length + 1) + "/" + MAX_DETAIL_PAGES);

        try {
          const focus = await runVisualDetailScript(tab.id, "focus", candidate.uid);
          if (!focus || !focus.rect || focus.rect.width < 10 || focus.rect.height < 10) continue;
          await delay(DETAIL_DELAY_MS);
          const viewportDataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
            format: "jpeg",
            quality: 92
          });
          const crop = await cropVisibleDataUrl(viewportDataUrl, focus.rect, focus.viewport, 24);
          details.push({
            id: "detail_" + String(details.length + 1).padStart(3, "0"),
            sourceUid: candidate.uid,
            kind: candidate.kind,
            label: candidate.label,
            mode: "enlarged-crop",
            dataUrl: crop.dataUrl,
            width: crop.width,
            height: crop.height,
            sourceWidth: candidate.width,
            sourceHeight: candidate.height
          });

          if (candidate.canOpen && details.length < MAX_DETAIL_PAGES) {
            const opened = await runVisualDetailScript(tab.id, "open", candidate.uid);
    if (opened && opened.opened) {
      await delay(900);
      const previewDataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
                format: "jpeg",
                quality: 92
              });
              const previewDimensions = await getImageDimensions(previewDataUrl);
              details.push({
                id: "detail_" + String(details.length + 1).padStart(3, "0"),
                sourceUid: candidate.uid,
                kind: candidate.kind,
                label: candidate.label,
                mode: "opened-preview",
                dataUrl: previewDataUrl,
                width: previewDimensions.width,
                height: previewDimensions.height,
                sourceWidth: candidate.width,
                sourceHeight: candidate.height
              });
              await runVisualDetailScript(tab.id, "close", candidate.uid).catch(() => {});
              await delay(250);
            }
          }
        } catch (error) {
          console.warn("Could not capture detail", candidate, error);
        }

        if (details.length >= MAX_DETAIL_PAGES) break;
      }

      if (details.length >= MAX_DETAIL_PAGES) break;
    }
  } finally {
    await runVisualCaptureScript(tab.id, "restore", initial.originalScrollTop).catch(() => {});
    await runVisualDetailScript(tab.id, "cleanup", null).catch(() => {});
  }

  return details.slice(0, MAX_DETAIL_PAGES);
}

async function runVisualDetailScript(tabId, mode, uid) {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [mode, uid],
    func: (detailMode, detailUid) => {
      function visibleRect(element) {
        const rect = element.getBoundingClientRect();
        return {
          left: Math.max(0, rect.left),
          top: Math.max(0, rect.top),
          right: Math.min(window.innerWidth, rect.right),
          bottom: Math.min(window.innerHeight, rect.bottom),
          width: Math.max(0, Math.min(window.innerWidth, rect.right) - Math.max(0, rect.left)),
          height: Math.max(0, Math.min(window.innerHeight, rect.bottom) - Math.max(0, rect.top))
        };
      }

      function isVisible(element) {
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== "none" &&
          style.visibility !== "hidden" &&
          rect.width >= 24 &&
          rect.height >= 24 &&
          rect.bottom > 0 &&
          rect.right > 0 &&
          rect.top < window.innerHeight &&
          rect.left < window.innerWidth;
      }

      function hasBackgroundImage(element) {
        const image = window.getComputedStyle(element).backgroundImage;
        return image && image !== "none" && image.includes("url(");
      }

      function labelFor(element) {
        return [
          element.getAttribute("alt"),
          element.getAttribute("title"),
          element.getAttribute("aria-label"),
          element.closest("[aria-label]") && element.closest("[aria-label]").getAttribute("aria-label"),
          element.closest("[data-testid]") && element.closest("[data-testid]").getAttribute("data-testid"),
          element.parentElement && element.parentElement.innerText
        ].filter(Boolean).join(" | ").replace(/\s+/g, " ").trim().slice(0, 240);
      }

      function kindFor(element) {
        const tag = element.tagName.toLowerCase();
        if (tag === "img") return "image";
        if (tag === "canvas") return "canvas";
        if (tag === "svg") return "svg";
        if (tag === "video") return "video";
        if (hasBackgroundImage(element)) return "background-image";
        return tag;
      }

      function clickTargetFor(element) {
        const target = element.closest("button, [role='button'], [onclick], [class*='preview'], [class*='thumb'], [class*='image'], [class*='attachment']");
        if (!target) return null;
        if (target.closest("a[href]")) return null;
        return target;
      }

      function discover() {
        const selector = [
          "img",
          "canvas",
          "svg",
          "video",
          "[style*='background-image']",
          "[class*='image']",
          "[class*='preview']",
          "[class*='thumb']",
          "[class*='attachment']"
        ].join(",");
        const elements = Array.from(document.querySelectorAll(selector)).filter((element) => {
          if (!isVisible(element)) return false;
          const tag = element.tagName.toLowerCase();
          return tag === "img" || tag === "canvas" || tag === "svg" || tag === "video" || hasBackgroundImage(element);
        });
        const seen = new Set();
        window.__aicbVisualDetails = [];

        for (const element of elements) {
          const rect = element.getBoundingClientRect();
          const key = [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height), kindFor(element)].join(":");
          if (seen.has(key)) continue;
          seen.add(key);

          const clickTarget = clickTargetFor(element);
          const uid = "visual_" + String(window.__aicbVisualDetails.length + 1).padStart(3, "0");
          window.__aicbVisualDetails.push({ uid, element, clickTarget });
        }

        return window.__aicbVisualDetails.map((entry) => {
          const rect = entry.element.getBoundingClientRect();
          const area = rect.width * rect.height;
          const label = labelFor(entry.element);
          return {
            uid: entry.uid,
            kind: kindFor(entry.element),
            label,
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            area: Math.round(area),
            canOpen: Boolean(entry.clickTarget),
            score: Math.round(area * (entry.clickTarget ? 1.35 : 1) * (label ? 1.1 : 1))
          };
        });
      }

      function getEntry() {
        const entries = window.__aicbVisualDetails || [];
        return entries.find((entry) => entry.uid === detailUid);
      }

      function currentInfo(entry) {
        const rect = visibleRect(entry.element);
        return {
          uid: entry.uid,
          rect,
          viewport: {
            width: window.innerWidth,
            height: window.innerHeight,
            devicePixelRatio: window.devicePixelRatio || 1
          }
        };
      }

      if (detailMode === "list") return discover();
      if (detailMode === "cleanup") {
        delete window.__aicbVisualDetails;
        return { cleaned: true };
      }

      const entry = getEntry();
      if (!entry || !document.contains(entry.element)) return null;

      if (detailMode === "focus") {
        entry.element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        return currentInfo(entry);
      }

      if (detailMode === "open") {
        if (!entry.clickTarget || !document.contains(entry.clickTarget)) return { opened: false };
        const before = document.body.innerText.length;
        if (typeof entry.clickTarget.click === "function") {
          entry.clickTarget.click();
        } else {
          entry.clickTarget.dispatchEvent(new MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            view: window
          }));
        }
        return { opened: true, before };
      }

      if (detailMode === "close") {
        const closeButton = Array.from(document.querySelectorAll("button, [role='button']")).find((button) => {
          const label = [
            button.getAttribute("aria-label"),
            button.getAttribute("title"),
            button.textContent
          ].join(" ").toLowerCase();
          return label.includes("close") || label.includes("dismiss") || label === "x" || label === "×";
        });
        if (closeButton && typeof closeButton.click === "function") closeButton.click();
        document.dispatchEvent(new KeyboardEvent("keydown", {
          key: "Escape",
          code: "Escape",
          keyCode: 27,
          which: 27,
          bubbles: true
        }));
        return { closed: true };
      }

      return currentInfo(entry);
    }
  });

  return result.result;
}

async function cropVisibleDataUrl(dataUrl, rect, viewport, paddingCss) {
  const dimensions = await getImageDimensions(dataUrl);
  const scaleX = dimensions.width / Math.max(1, viewport.width);
  const scaleY = dimensions.height / Math.max(1, viewport.height);
  const paddingX = paddingCss * scaleX;
  const paddingY = paddingCss * scaleY;
  const x = Math.max(0, Math.floor(rect.left * scaleX - paddingX));
  const y = Math.max(0, Math.floor(rect.top * scaleY - paddingY));
  const right = Math.min(dimensions.width, Math.ceil(rect.right * scaleX + paddingX));
  const bottom = Math.min(dimensions.height, Math.ceil(rect.bottom * scaleY + paddingY));
  const width = Math.max(1, right - x);
  const height = Math.max(1, bottom - y);

  const image = await loadImage(dataUrl);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  context.drawImage(image, x, y, width, height, 0, 0, width, height);

  return {
    dataUrl: canvas.toDataURL("image/jpeg", 0.94),
    width,
    height
  };
}

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Could not load image."));
    image.src = dataUrl;
  });
}

async function collectOriginalImages(tab) {
  await runVisualCaptureScript(tab.id, "prepare", null);
  await delay(900);
  const initial = await runVisualCaptureScript(tab.id, "measure", null);
  const maxScroll = Math.max(0, initial.scrollHeight - initial.clientHeight);
  const step = Math.max(280, Math.floor(initial.clientHeight * 0.72));
  let positions = [0];
  const seen = new Set();
  const originals = [];

  if (maxScroll > 0) {
    positions = [];
    for (let position = 0; position < maxScroll; position += step) {
      positions.push(position);
    }
    positions.push(maxScroll);
  }

  positions = uniqueNumbers(positions);
  if (positions.length > MAX_SCREENSHOT_PAGES) {
    positions = sampleNumbers(positions, MAX_SCREENSHOT_PAGES);
  }

  try {
    for (let scrollIndex = 0; scrollIndex < positions.length; scrollIndex += 1) {
      await runVisualCaptureScript(tab.id, "scroll", positions[scrollIndex]);
      await delay(700);
      const candidates = await runOriginalImageScript(tab.id, "list", null);

      for (const candidate of candidates.slice(0, MAX_CANDIDATES_PER_SCROLL)) {
        const key = [
          candidate.label,
          candidate.thumbnailUrl,
          candidate.width,
          candidate.height,
          Math.round(candidate.area / 1000)
        ].join("|");
        if (seen.has(key)) continue;
        seen.add(key);

        setStatus("Original " + (originals.length + 1) + "/" + MAX_ORIGINAL_IMAGES);

        try {
          const opened = await runOriginalImageScript(tab.id, "open-original", {
            uid: candidate.uid,
            waitMs: ORIGINAL_PREVIEW_WAIT_MS
          });
          const result = await fetchBestOriginalImage(candidate, opened);
          if (result && result.dataUrl) {
            originals.push({
              id: "original_" + String(originals.length + 1).padStart(3, "0"),
              label: opened.label || candidate.label || "Image reference",
              url: result.url,
              dataUrl: result.dataUrl,
              width: result.width,
              height: result.height,
              scaledFromWidth: result.scaledFromWidth,
              scaledFromHeight: result.scaledFromHeight,
              scaledTo1080p: Boolean(result.scaledTo1080p),
              mimeType: result.mimeType,
              byteSize: result.byteSize,
              source: opened.source || "opened-preview",
              thumbnailWidth: candidate.width,
              thumbnailHeight: candidate.height
            });
          }
        } catch (error) {
          console.warn("Could not fetch original image", candidate, error);
        } finally {
          await runOriginalImageScript(tab.id, "close", null).catch(() => {});
          await delay(250);
        }

        if (originals.length >= MAX_ORIGINAL_IMAGES) break;
      }

      if (originals.length >= MAX_ORIGINAL_IMAGES) break;
    }
  } finally {
    await runVisualCaptureScript(tab.id, "restore", initial.originalScrollTop).catch(() => {});
    await runOriginalImageScript(tab.id, "cleanup", null).catch(() => {});
  }

  return originals;
}

async function collectTranscriptImageOriginals(capsule) {
  const refs = getTranscriptImageReferences(capsule)
    .filter((ref) => ref.url)
    .filter((ref) => ref.width >= 40 && ref.height >= 40);
  const originals = [];
  const seen = new Set();

  for (const ref of refs) {
    const key = ref.sourceKey || ref.url;
    if (seen.has(key)) continue;
    seen.add(key);
    setStatus("Transcript " + (originals.length + 1) + "/" + refs.length);

    try {
      const result = await fetchBestOriginalImage({
        label: ref.nearbyText || ref.imageId || "Transcript image",
        thumbnailUrl: ref.url,
        urls: ref.candidateUrls && ref.candidateUrls.length ? ref.candidateUrls : [ref.url],
        width: ref.width,
        height: ref.height
      }, {
        urls: ref.candidateUrls && ref.candidateUrls.length ? ref.candidateUrls : [ref.url],
        label: ref.nearbyText || ref.imageId || "Transcript image",
        source: "transcript-url"
      });

      if (result && result.dataUrl) {
        originals.push({
          id: "transcript_" + String(originals.length + 1).padStart(3, "0"),
          label: ref.nearbyText || ref.imageId || "Transcript image",
          url: result.url,
          dataUrl: result.dataUrl,
          width: result.width,
          height: result.height,
          scaledFromWidth: result.scaledFromWidth,
          scaledFromHeight: result.scaledFromHeight,
          scaledTo1080p: Boolean(result.scaledTo1080p),
          mimeType: result.mimeType,
          byteSize: result.byteSize,
          source: result.source || "transcript-url",
          thumbnailWidth: ref.width,
          thumbnailHeight: ref.height
        });
      }
    } catch (error) {
      console.warn("Could not fetch transcript image", ref.url, error);
    }
  }

  return originals;
}

function getLoadedImageResources(capsule) {
  const resources = capsule && capsule.assets && Array.isArray(capsule.assets.loadedImageResources)
    ? capsule.assets.loadedImageResources
    : [];

  return resources
    .map((resource) => typeof resource === "string" ? { url: resource } : resource)
    .filter((resource) => resource && resource.url)
    .filter((resource) => !isLikelyUiResourceUrl(resource.url));
}

async function collectLoadedResourceOriginals(capsule) {
  const resources = getLoadedImageResources(capsule);
  const originals = [];
  const allowedSourceKeys = new Set(
    getTranscriptImageReferences(capsule)
      .map((ref) => ref.sourceKey)
      .filter(Boolean)
  );
  const groups = groupLoadedImageResources(resources, allowedSourceKeys)
    .slice(0, MAX_LOADED_RESOURCE_GROUPS);

  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index];
    setStatus("Loaded resource " + (index + 1) + "/" + groups.length);

    try {
      const result = await fetchBestOriginalImage({
        label: group.label,
        thumbnailUrl: group.urls[0],
        urls: group.urls,
        width: null,
        height: null
      }, {
        urls: group.urls,
        label: group.label,
        source: "loaded-resource"
      });

      if (result && result.dataUrl) {
        originals.push({
          id: "resource_" + String(originals.length + 1).padStart(3, "0"),
          label: group.label,
          url: result.url,
          dataUrl: result.dataUrl,
          width: result.width,
          height: result.height,
          scaledFromWidth: result.scaledFromWidth,
          scaledFromHeight: result.scaledFromHeight,
          scaledTo1080p: Boolean(result.scaledTo1080p),
          mimeType: result.mimeType,
          byteSize: result.byteSize,
          source: "loaded-resource",
          thumbnailWidth: null,
          thumbnailHeight: null
        });
      }
    } catch (error) {
      console.warn("Could not fetch loaded image resource", group.urls[0], error);
    }
  }

  return originals;
}

function groupLoadedImageResources(resources, allowedSourceKeys) {
  const byKey = new Map();

  for (const resource of resources) {
    const sourceKey = extractBlobSourceId(resource.url);
    const key = sourceKey || normalizeImageUrlForDedupe(resource.url);
    if (!key) continue;
    if (allowedSourceKeys && allowedSourceKeys.size && sourceKey && !allowedSourceKeys.has(sourceKey)) continue;
    if (allowedSourceKeys && allowedSourceKeys.size && !sourceKey) continue;

    if (!byKey.has(key)) {
      byKey.set(key, {
        key,
        label: resource.url,
        urls: []
      });
    }

    const group = byKey.get(key);
    if (!group.urls.includes(resource.url)) group.urls.push(resource.url);
    if (imageResourcePreferenceScore(resource.url) > imageResourcePreferenceScore(group.label)) {
      group.label = resource.url;
    }
  }

  return Array.from(byKey.values())
    .map((group) => ({
      ...group,
      urls: group.urls.sort((a, b) => imageResourcePreferenceScore(b) - imageResourcePreferenceScore(a))
    }))
    .sort((a, b) => imageResourcePreferenceScore(b.urls[0]) - imageResourcePreferenceScore(a.urls[0]));
}

function imageResourcePreferenceScore(url) {
  const value = String(url || "");
  let score = 0;

  if (/prod-chat-kimi\.tos/i.test(value)) score += 100;
  if (/[?&]t=(p|o|origin|original|download)(?:&|$)/i.test(value)) score += 90;
  if (/x-tos-process=image/i.test(value)) score += 45;
  if (/\/files\/blob\//i.test(value)) score += 20;
  if (/[?&]t=t(?:&|$)/i.test(value)) score -= 80;
  if (/avatar|favicon|emoji|sprite|icon|logo|brand|profile/i.test(value)) score -= 120;

  return score;
}

async function runOriginalImageScript(tabId, mode, payload) {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [mode, payload],
    func: async (imageMode, imagePayload) => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

      function isVisible(element) {
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== "none" &&
          style.visibility !== "hidden" &&
          rect.width >= 24 &&
          rect.height >= 24 &&
          rect.bottom > 0 &&
          rect.right > 0 &&
          rect.top < window.innerHeight &&
          rect.left < window.innerWidth;
      }

      function getUrlFromStyle(element) {
        const background = window.getComputedStyle(element).backgroundImage || "";
        const match = /url\((['"]?)(.*?)\1\)/.exec(background);
        return match ? match[2] : "";
      }

      function srcsetUrls(value) {
        return String(value || "")
          .split(",")
          .map((part) => part.trim().split(/\s+/)[0])
          .filter(Boolean);
      }

      function normalizeUrl(value) {
        if (!value) return "";
        try {
          return new URL(value, location.href).href;
        } catch (_error) {
          return String(value);
        }
      }

      function collectUrls(element) {
        const urls = new Set();
        const attrs = ["src", "currentSrc", "href", "data-src", "data-url", "data-original", "data-origin", "data-file", "data-large", "data-large-url", "data-preview", "data-image", "data-full", "data-full-url"];
        let node = element;
        let depth = 0;

        while (node && node.nodeType === 1 && depth < 5) {
          for (const attr of attrs) {
            const value = attr === "currentSrc" ? node.currentSrc : node.getAttribute && node.getAttribute(attr);
            const normalized = normalizeUrl(value);
            if (normalized && /^(https?:|blob:|data:)/.test(normalized)) urls.add(normalized);
          }

          if (node.getAttribute) {
            srcsetUrls(node.getAttribute("srcset")).forEach((url) => {
              const normalized = normalizeUrl(url);
              if (/^(https?:|blob:|data:)/.test(normalized)) urls.add(normalized);
            });
            const bg = normalizeUrl(getUrlFromStyle(node));
            if (bg && /^(https?:|blob:|data:)/.test(bg)) urls.add(bg);
          }

          node = node.parentElement;
          depth += 1;
        }

        const link = element.closest("a[href]");
        if (link && /^(https?:|blob:|data:)/.test(link.href)) urls.add(link.href);

        return Array.from(urls);
      }

      function labelFor(element) {
        return [
          element.getAttribute("alt"),
          element.getAttribute("title"),
          element.getAttribute("aria-label"),
          element.closest("[aria-label]") && element.closest("[aria-label]").getAttribute("aria-label"),
          element.parentElement && element.parentElement.innerText
        ].filter(Boolean).join(" | ").replace(/\s+/g, " ").trim().slice(0, 240);
      }

      function clickTargetFor(element) {
        const target = element.closest("button, [role='button'], [onclick], [class*='preview'], [class*='thumb'], [class*='image'], [class*='attachment']");
        if (!target) return element;
        if (target.closest("a[href]")) return element;
        return target;
      }

      function kindFor(element) {
        const tag = element.tagName.toLowerCase();
        if (tag === "img") return "image";
        if (tag === "canvas") return "canvas";
        if (tag === "svg") return "svg";
        if (getUrlFromStyle(element)) return "background-image";
        return tag;
      }

      function discover() {
        const elements = Array.from(document.querySelectorAll([
          "img",
          "canvas",
          "svg",
          "[style*='background-image']",
          "[class*='image']",
          "[class*='preview']",
          "[class*='thumb']",
          "[class*='attachment']"
        ].join(","))).filter((element) => {
          if (!isVisible(element)) return false;
          const tag = element.tagName.toLowerCase();
          return tag === "img" || tag === "canvas" || tag === "svg" || getUrlFromStyle(element);
        });
        const seen = new Set();
        window.__aicbOriginalCandidates = [];

        for (const element of elements) {
          const rect = element.getBoundingClientRect();
          const urls = collectUrls(element);
          const key = [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height), urls[0] || ""].join(":");
          if (seen.has(key)) continue;
          seen.add(key);

          const uid = "orig_" + String(window.__aicbOriginalCandidates.length + 1).padStart(3, "0");
          window.__aicbOriginalCandidates.push({
            uid,
            element,
            clickTarget: clickTargetFor(element)
          });
        }

        return window.__aicbOriginalCandidates.map((entry) => {
          const rect = entry.element.getBoundingClientRect();
          const urls = collectUrls(entry.element);
          const area = rect.width * rect.height;
          return {
            uid: entry.uid,
            kind: kindFor(entry.element),
            label: labelFor(entry.element),
            thumbnailUrl: urls[0] || "",
            urls,
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            area: Math.round(area),
            score: Math.round(area * (entry.clickTarget ? 1.35 : 1) * (urls.length ? 1.2 : 1))
          };
        }).sort((a, b) => b.score - a.score);
      }

      function largestVisibleImage() {
        const visuals = Array.from(document.querySelectorAll("img, canvas, svg, [style*='background-image']")).filter(isVisible);
        let best = null;

        for (const element of visuals) {
          const rect = element.getBoundingClientRect();
          const tag = element.tagName.toLowerCase();
          const naturalWidth = element.naturalWidth || Math.round(rect.width);
          const naturalHeight = element.naturalHeight || Math.round(rect.height);
          const area = rect.width * rect.height;
          const urls = collectUrls(element);
          const style = window.getComputedStyle(element);
          let fixedBonus = 1;
          let node = element;

          while (node && node.nodeType === 1) {
            const position = window.getComputedStyle(node).position;
            if (position === "fixed" || position === "sticky") {
              fixedBonus = 1.8;
              break;
            }
            node = node.parentElement;
          }

          const score = area * fixedBonus * (naturalWidth * naturalHeight > area ? 1.25 : 1) * (urls.length ? 1.2 : 1);
          if (!best || score > best.score) {
            best = {
              element,
              tag,
              rect,
              naturalWidth,
              naturalHeight,
              label: labelFor(element),
              urls,
              score,
              objectFit: style.objectFit
            };
          }
        }

        return best;
      }

      function hasLikelyOriginalUrl(urls) {
        return urls.some((url) => {
          const value = String(url || "");
          if (/[?&]t=(p|o|origin|original|download)(?:&|$)/i.test(value)) return true;
          if (/prod-chat-kimi\.tos/i.test(value)) return true;
          if (/x-tos-process=image/i.test(value)) return true;
          return /\/files\/blob\//i.test(value) && !/[?&]t=t(?:&|$)/i.test(value);
        });
      }

      async function canvasDataUrl(element) {
        if (element.tagName.toLowerCase() !== "canvas") return "";
        try {
          return element.toDataURL("image/png");
        } catch (_error) {
          return "";
        }
      }

      async function blobUrlDataUrl(url) {
        if (!url || !String(url).startsWith("blob:")) return "";
        try {
          const response = await fetch(url);
          const blob = await response.blob();
          return await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ""));
            reader.onerror = () => reject(reader.error || new Error("Could not read blob URL."));
            reader.readAsDataURL(blob);
          });
        } catch (_error) {
          return "";
        }
      }

      function closePreview() {
        const closeButton = Array.from(document.querySelectorAll("button, [role='button']")).find((button) => {
          const label = [
            button.getAttribute("aria-label"),
            button.getAttribute("title"),
            button.textContent
          ].join(" ").toLowerCase().trim();
          return label.includes("close") || label.includes("dismiss") || label === "x" || label === "×";
        });
        if (closeButton && typeof closeButton.click === "function") closeButton.click();
        document.dispatchEvent(new KeyboardEvent("keydown", {
          key: "Escape",
          code: "Escape",
          keyCode: 27,
          which: 27,
          bubbles: true
        }));
      }

      if (imageMode === "list") return discover();
      if (imageMode === "cleanup") {
        delete window.__aicbOriginalCandidates;
        return { cleaned: true };
      }
      if (imageMode === "close") {
        closePreview();
        return { closed: true };
      }

      const entries = window.__aicbOriginalCandidates || [];
      const entry = entries.find((candidate) => candidate.uid === imagePayload.uid);
      if (!entry || !document.contains(entry.element)) return { ok: false, error: "candidate-missing" };

      entry.element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      await wait(250);

      const before = largestVisibleImage();
      if (entry.clickTarget && typeof entry.clickTarget.click === "function") {
        entry.clickTarget.click();
      } else {
        entry.element.dispatchEvent(new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          view: window
        }));
      }

      const start = Date.now();
      let best = before;

      while (Date.now() - start < imagePayload.waitMs) {
        await wait(250);
        const current = largestVisibleImage();
        if (current && (!best || current.score > best.score)) best = current;
        const currentArea = current ? current.naturalWidth * current.naturalHeight : 0;
        if (current && current.urls.length && current.rect.width > Math.max(180, entry.element.getBoundingClientRect().width * 1.4) && (currentArea > 500000 || hasLikelyOriginalUrl(current.urls))) {
          best = current;
          break;
        }
        if (current && currentArea > 800000) {
          best = current;
          break;
        }
      }

      if (!best) return { ok: false, error: "no-visible-image" };

      const dataUrl = await canvasDataUrl(best.element) || await blobUrlDataUrl(best.urls.find((url) => String(url).startsWith("blob:")));
      return {
        ok: true,
        label: best.label || labelFor(entry.element),
        source: best === before ? "thumbnail-or-visible" : "opened-preview",
        urls: best.urls,
        dataUrl,
        kind: best.tag,
        width: Math.round(best.rect.width),
        height: Math.round(best.rect.height),
        naturalWidth: best.naturalWidth,
        naturalHeight: best.naturalHeight
      };
    }
  });

  return result.result;
}

async function fetchBestOriginalImage(candidate, opened) {
  const urls = expandImageUrlCandidates([
    ...(opened && Array.isArray(opened.urls) ? opened.urls : []),
    ...(candidate && Array.isArray(candidate.urls) ? candidate.urls : []),
    candidate && candidate.thumbnailUrl
  ].filter(Boolean));
  const fetched = [];

  if (opened && opened.dataUrl) {
    const dimensions = await getImageDimensions(opened.dataUrl);
    fetched.push({
      url: "canvas-snapshot",
      dataUrl: opened.dataUrl,
      width: dimensions.width,
      height: dimensions.height,
      mimeType: parseDataUrlMime(opened.dataUrl),
      byteSize: approximateDataUrlBytes(opened.dataUrl),
      source: opened.source || "opened-preview"
    });
  }

  const orderedUrls = urls
    .slice()
    .sort((a, b) => imageResourcePreferenceScore(b) - imageResourcePreferenceScore(a))
    .slice(0, MAX_FETCH_CANDIDATES);

  for (const url of orderedUrls) {
    if (String(url).startsWith("data:")) {
      const dimensions = await getImageDimensions(url);
      const fetchedImage = {
        url: "inline-data-url",
        dataUrl: url,
        width: dimensions.width,
        height: dimensions.height,
        mimeType: parseDataUrlMime(url),
        byteSize: approximateDataUrlBytes(url),
        source: opened && opened.source
      };
      fetched.push(fetchedImage);
      if (isGoodFetchedImage(fetchedImage, url)) return fetchedImage;
      continue;
    }

    if (!/^https?:/.test(String(url))) continue;

    try {
      const response = await fetchWithTimeout(url, {
        credentials: "include",
        cache: "force-cache"
      }, IMAGE_FETCH_TIMEOUT_MS);
      if (!response.ok) continue;
      const blob = await withTimeout(response.blob(), IMAGE_FETCH_TIMEOUT_MS, "Image download");
      if (!String(blob.type || "").startsWith("image/")) continue;
      const imageData = await withTimeout(blobToExportImageData(blob), IMAGE_FETCH_TIMEOUT_MS, "Image decode");
      const fetchedImage = {
        url,
        dataUrl: imageData.dataUrl,
        width: imageData.width,
        height: imageData.height,
        scaledFromWidth: imageData.scaledFromWidth,
        scaledFromHeight: imageData.scaledFromHeight,
        scaledTo1080p: Boolean(imageData.scaledTo1080p),
        mimeType: imageData.mimeType || blob.type || parseDataUrlMime(imageData.dataUrl),
        byteSize: imageData.byteSize || blob.size,
        source: opened && opened.source
      };
      fetched.push(fetchedImage);
      if (isGoodFetchedImage(fetchedImage, url)) return fetchedImage;
    } catch (error) {
      console.warn("Image fetch failed", url, error);
    }
  }

  return fetched.sort((a, b) => (b.width * b.height) - (a.width * a.height))[0] || null;
}

function isGoodFetchedImage(image, url) {
  const width = image.width || 0;
  const height = image.height || 0;
  const area = width * height;
  const sourceScore = imageResourcePreferenceScore(url);

  if (/[?&]t=t(?:&|$)/i.test(String(url || ""))) return false;
  if (width >= LOW_RES_REFERENCE_WIDTH && height >= LOW_RES_REFERENCE_HEIGHT) return true;
  if (sourceScore >= 90 && area >= 500000) return true;
  if (sourceScore >= 100 && area >= 300000) return true;
  return false;
}

function expandImageUrlCandidates(urls) {
  const candidates = new Set();

  for (const raw of urls) {
    if (!raw) continue;
    const url = String(raw);
    candidates.add(url);

    try {
      const parsed = new URL(url);
      const removable = [
        "x-oss-process",
        "x-tos-process",
        "imageView2",
        "imageMogr2",
        "w",
        "width",
        "h",
        "height",
        "size",
        "thumbnail",
        "thumb",
        "resize",
        "format",
        "quality",
        "q"
      ];

      for (const key of removable) {
        if (parsed.searchParams.has(key)) {
          const clone = new URL(url);
          clone.searchParams.delete(key);
          candidates.add(clone.href);
        }
      }

      if (removable.some((key) => parsed.searchParams.has(key))) {
        const clone = new URL(url);
        for (const key of removable) clone.searchParams.delete(key);
        candidates.add(clone.href);
      }

      if (isKimiSignedObjectUrl(parsed)) {
        const variants = ["p", ""];
        for (const variant of variants) {
          const clone = new URL(url);
          if (variant) {
            clone.searchParams.set("t", variant);
          } else {
            clone.searchParams.delete("t");
          }
          candidates.add(clone.href);
        }
      }

      if (/\/(thumbnail|thumb|resize|small|preview)\//i.test(parsed.pathname)) {
        const clone = new URL(url);
        clone.pathname = clone.pathname.replace(/\/(thumbnail|thumb|resize|small|preview)\//gi, "/");
        candidates.add(clone.href);
      }
    } catch (_error) {}
  }

  return Array.from(candidates);
}

function isKimiSignedObjectUrl(parsed) {
  return /(^|\.)kimi\.com$/i.test(parsed.hostname) &&
    /\/apiv2-files\/sign-obj\//i.test(parsed.pathname);
}

async function buildOriginalDetailPages(originals) {
  const pages = [];

  for (const original of originals) {
    pages.push({
      id: original.id,
      kind: "original-image",
      label: original.label,
      mode: "original-full",
      dataUrl: original.dataUrl,
      width: original.width,
      height: original.height,
      sourceWidth: original.thumbnailWidth,
      sourceHeight: original.thumbnailHeight
    });

    const tiles = await makeOriginalTiles(original);
    pages.push(...tiles);
  }

  return pages.slice(0, MAX_DETAIL_PAGES + MAX_ORIGINAL_IMAGES);
}

async function makeOriginalTiles(original) {
  if (original.width < 1300 && original.height < 1000) return [];

  const image = await loadImage(original.dataUrl);
  const cols = original.width >= 1700 ? 2 : 1;
  const rows = original.height >= 1400 ? 3 : 2;
  const tiles = [];

  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const x = Math.floor((original.width / cols) * col);
      const y = Math.floor((original.height / rows) * row);
      const width = col === cols - 1 ? original.width - x : Math.ceil(original.width / cols);
      const height = row === rows - 1 ? original.height - y : Math.ceil(original.height / rows);
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      context.drawImage(image, x, y, width, height, 0, 0, width, height);
      tiles.push({
        id: original.id + "_tile_" + (tiles.length + 1),
        kind: "original-image-tile",
        label: original.label,
        mode: "original-detail-tile",
        dataUrl: canvas.toDataURL("image/jpeg", 0.94),
        width,
        height,
        sourceWidth: original.width,
        sourceHeight: original.height
      });
    }
  }

  return tiles;
}

async function networkCapturedImagesToOriginals(networkImages) {
  const originals = [];

  for (const image of networkImages || []) {
    if (!image || image.skipped) continue;

    if (image.body) {
      const mimeType = normalizeImageMime(image.mimeType, image.url);
      const dataUrl = image.base64Encoded
        ? "data:" + mimeType + ";base64," + image.body
        : bodyTextToDataUrl(image.body, mimeType);

      try {
        const dimensions = await getImageDimensions(dataUrl);
        originals.push({
          id: "network_" + String(originals.length + 1).padStart(3, "0"),
          label: image.url || "Network image",
          url: image.url,
          dataUrl,
          width: dimensions.width,
          height: dimensions.height,
          mimeType,
          byteSize: image.byteSize || approximateDataUrlBytes(dataUrl),
          source: "debugger-network-body",
          thumbnailWidth: null,
          thumbnailHeight: null
        });
        continue;
      } catch (error) {
        console.warn("Could not decode network image body", image.url, error);
      }
    }

    if (image.url) {
      try {
        const fetched = await fetchBestOriginalImage({
          label: image.url,
          thumbnailUrl: image.url,
          urls: [image.url],
          width: null,
          height: null
        }, {
          urls: [image.url],
          label: image.url,
          source: "debugger-network-url"
        });
        if (fetched) {
          originals.push({
            id: "network_" + String(originals.length + 1).padStart(3, "0"),
            label: image.url,
            url: fetched.url,
            dataUrl: fetched.dataUrl,
            width: fetched.width,
            height: fetched.height,
            scaledFromWidth: fetched.scaledFromWidth,
            scaledFromHeight: fetched.scaledFromHeight,
            scaledTo1080p: Boolean(fetched.scaledTo1080p),
            mimeType: fetched.mimeType,
            byteSize: fetched.byteSize,
            source: "debugger-network-url",
            thumbnailWidth: null,
            thumbnailHeight: null
          });
        }
      } catch (error) {
        console.warn("Could not fetch network image URL", image.url, error);
      }
    }
  }

  return originals;
}

function normalizeImageMime(mimeType, url) {
  const normalized = String(mimeType || "").split(";", 1)[0].toLowerCase();
  if (normalized.startsWith("image/")) return normalized;
  if (/\.png(\?|#|$)/i.test(url || "")) return "image/png";
  if (/\.jpe?g(\?|#|$)/i.test(url || "")) return "image/jpeg";
  if (/\.webp(\?|#|$)/i.test(url || "")) return "image/webp";
  if (/\.gif(\?|#|$)/i.test(url || "")) return "image/gif";
  if (/\.svg(\?|#|$)/i.test(url || "")) return "image/svg+xml";
  if (/\.avif(\?|#|$)/i.test(url || "")) return "image/avif";
  return "image/png";
}

function bodyTextToDataUrl(body, mimeType) {
  if (mimeType === "image/svg+xml") {
    return "data:" + mimeType + ";charset=utf-8," + encodeURIComponent(body);
  }

  const bytes = new TextEncoder().encode(body);
  return "data:" + mimeType + ";base64," + bytesToBase64(bytes);
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;

  for (let index = 0; index < bytes.length; index += chunkSize) {
    const chunk = bytes.subarray(index, index + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }

  return btoa(binary);
}

function buildVisualPdf(capsule, screenshots, details) {
  const pageWidth = 612;
  const pageHeight = 792;
  const objects = [null];
  const pageIds = [];

  const catalogId = reserveObject(objects);
  const pagesId = reserveObject(objects);
  const fontId = addObject(objects, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const textPages = paginateLines(wrapPdfText(buildPdfNarrative(capsule, screenshots, details), 92), 54);

  for (const lines of textPages) {
    const content = buildTextPageContent(lines);
    const contentId = addStreamObject(objects, "<<", new TextEncoder().encode(content));
    const pageId = addObject(objects, [
      "<< /Type /Page /Parent " + pagesId + " 0 R /MediaBox [0 0 " + pageWidth + " " + pageHeight + "] ",
      "/Resources << /Font << /F1 " + fontId + " 0 R >> >> ",
      "/Contents " + contentId + " 0 R >>"
    ].join(""));
    pageIds.push(pageId);
  }

  details.forEach((detail, index) => {
    const imageBytes = dataUrlToBytes(detail.dataUrl);
    const imageId = addStreamObject(objects, [
      "<< /Type /XObject /Subtype /Image",
      "/Width " + detail.width,
      "/Height " + detail.height,
      "/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode"
    ].join(" "), imageBytes);

    const imageBox = fitRect(detail.width, detail.height, 540, 650);
    const x = (pageWidth - imageBox.width) / 2;
    const y = 78 + (650 - imageBox.height) / 2;
    const caption = "Visual detail " + (index + 1) + " of " + details.length + " | " + detail.mode + " | " + detail.kind + " | " + String(detail.label || "").slice(0, 80);
    const content = [
      "BT /F1 10 Tf 36 748 Td (" + pdfEscape(caption) + ") Tj ET",
      "q " + numberForPdf(imageBox.width) + " 0 0 " + numberForPdf(imageBox.height) + " " + numberForPdf(x) + " " + numberForPdf(y) + " cm /Im1 Do Q"
    ].join("\n");
    const contentId = addStreamObject(objects, "<<", new TextEncoder().encode(content));
    const pageId = addObject(objects, [
      "<< /Type /Page /Parent " + pagesId + " 0 R /MediaBox [0 0 " + pageWidth + " " + pageHeight + "] ",
      "/Resources << /Font << /F1 " + fontId + " 0 R >> /XObject << /Im1 " + imageId + " 0 R >> >> ",
      "/Contents " + contentId + " 0 R >>"
    ].join(""));
    pageIds.push(pageId);
  });

  screenshots.forEach((screenshot, index) => {
    const imageBytes = dataUrlToBytes(screenshot.dataUrl);
    const imageId = addStreamObject(objects, [
      "<< /Type /XObject /Subtype /Image",
      "/Width " + screenshot.width,
      "/Height " + screenshot.height,
      "/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode"
    ].join(" "), imageBytes);

    const imageBox = fitRect(screenshot.width, screenshot.height, 540, 660);
    const x = (pageWidth - imageBox.width) / 2;
    const y = 84 + (660 - imageBox.height) / 2;
    const caption = "Rendered chat screenshot " + (index + 1) + " of " + screenshots.length + " | scroll " + screenshot.scrollTop + " / " + Math.max(0, screenshot.scrollHeight - screenshot.clientHeight);
    const content = [
      "BT /F1 11 Tf 36 748 Td (" + pdfEscape(caption) + ") Tj ET",
      "q " + numberForPdf(imageBox.width) + " 0 0 " + numberForPdf(imageBox.height) + " " + numberForPdf(x) + " " + numberForPdf(y) + " cm /Im1 Do Q"
    ].join("\n");
    const contentId = addStreamObject(objects, "<<", new TextEncoder().encode(content));
    const pageId = addObject(objects, [
      "<< /Type /Page /Parent " + pagesId + " 0 R /MediaBox [0 0 " + pageWidth + " " + pageHeight + "] ",
      "/Resources << /Font << /F1 " + fontId + " 0 R >> /XObject << /Im1 " + imageId + " 0 R >> >> ",
      "/Contents " + contentId + " 0 R >>"
    ].join(""));
    pageIds.push(pageId);
  });

  setObject(objects, pagesId, "<< /Type /Pages /Kids [" + pageIds.map((id) => id + " 0 R").join(" ") + "] /Count " + pageIds.length + " >>");
  setObject(objects, catalogId, "<< /Type /Catalog /Pages " + pagesId + " 0 R >>");

  return buildPdfBlob(objects);
}

function buildPdfNarrative(capsule, screenshots, details) {
  const transcript = Array.isArray(capsule.transcript) ? capsule.transcript : [];
  const originals = Array.isArray(capsule.originalImages) ? capsule.originalImages : [];
  const recentTranscript = transcript.slice(-30).map((message) => {
    return String(message.role || "unknown").toUpperCase() + " " + String(message.id || "") + "\n" + String(message.text || "");
  }).join("\n\n");
  const imageList = originals.map((image) => {
    return image.id + " | " + image.width + "x" + image.height + " | " + image.source + " | " + String(image.label || image.url || "").slice(0, 140);
  }).join("\n");

  return [
    "AI CONTEXT BRIDGE VISUAL HANDOFF",
    "",
    "Use this PDF as the single handoff file. It contains the written context plus directly fetched original images from opened chat attachments. For large images, extra tile pages are included so fine details stay readable.",
    "",
    "SOURCE",
    "Platform: " + ((capsule.source && capsule.source.platformName) || "Unknown"),
    "Title: " + ((capsule.source && capsule.source.title) || "Untitled"),
    "URL: " + ((capsule.source && capsule.source.url) || "Unknown"),
    "Captured: " + (capsule.createdAt || new Date().toISOString()),
    "Original images fetched: " + originals.length,
    "Visual detail pages: " + details.length,
    "Rendered screenshot pages: " + screenshots.length,
    "",
    "ORIGINAL IMAGES",
    imageList || "No original images were fetched. If visual context is missing, open the attachments once in the source chat so the preview image exists, then export again.",
    "",
    "HANDOFF",
    capsule.handoff || "No handoff summary was included.",
    "",
    "RECENT TRANSCRIPT",
    recentTranscript || "No transcript messages were included.",
    "",
    "INSTRUCTION FOR DESTINATION AI",
    "Continue from this context. Do not ask the user to paste the original chat. Use the original image pages and tile pages as the visual reference source."
  ].join("\n");
}

function wrapPdfText(text, maxChars) {
  const lines = [];

  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const words = rawLine.split(/\s+/).filter(Boolean);
    if (!words.length) {
      lines.push("");
      continue;
    }

    let line = "";
    for (const word of words) {
      const candidate = line ? line + " " + word : word;
      if (candidate.length > maxChars && line) {
        lines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    lines.push(line);
  }

  return lines;
}

function paginateLines(lines, maxLines) {
  const pages = [];

  for (let index = 0; index < lines.length; index += maxLines) {
    pages.push(lines.slice(index, index + maxLines));
  }

  return pages.length ? pages : [[]];
}

function buildTextPageContent(lines) {
  const commands = ["BT /F1 9 Tf 40 748 Td 12 TL"];

  for (const line of lines) {
    commands.push("(" + pdfEscape(line) + ") Tj T*");
  }

  commands.push("ET");
  return commands.join("\n");
}

function fitRect(width, height, maxWidth, maxHeight) {
  const scale = Math.min(maxWidth / width, maxHeight / height);
  return {
    width: width * scale,
    height: height * scale
  };
}

function reserveObject(objects) {
  objects.push(null);
  return objects.length - 1;
}

function setObject(objects, id, content) {
  objects[id] = normalizePdfChunks(content);
}

function addObject(objects, content) {
  const id = reserveObject(objects);
  setObject(objects, id, content);
  return id;
}

function addStreamObject(objects, dictStart, bytes) {
  const id = reserveObject(objects);
  const prefix = dictStart + " /Length " + bytes.length + " >>\nstream\n";
  objects[id] = [new TextEncoder().encode(prefix), bytes, new TextEncoder().encode("\nendstream")];
  return id;
}

function buildPdfBlob(objects) {
  const chunks = [new TextEncoder().encode("%PDF-1.4\n")];
  const offsets = [0];
  let length = chunks[0].length;

  for (let id = 1; id < objects.length; id += 1) {
    offsets[id] = length;
    const prefix = new TextEncoder().encode(id + " 0 obj\n");
    const suffix = new TextEncoder().encode("\nendobj\n");
    chunks.push(prefix, ...objects[id], suffix);
    length += prefix.length + objects[id].reduce((total, chunk) => total + chunk.length, 0) + suffix.length;
  }

  const xrefOffset = length;
  const xrefLines = ["xref", "0 " + objects.length, "0000000000 65535 f "];
  for (let id = 1; id < objects.length; id += 1) {
    xrefLines.push(String(offsets[id]).padStart(10, "0") + " 00000 n ");
  }

  const trailer = [
    xrefLines.join("\n"),
    "trailer << /Size " + objects.length + " /Root 1 0 R >>",
    "startxref",
    String(xrefOffset),
    "%%EOF"
  ].join("\n");
  chunks.push(new TextEncoder().encode(trailer));

  return new Blob(chunks, { type: "application/pdf" });
}

function normalizePdfChunks(content) {
  if (Array.isArray(content)) return content.map((chunk) => chunk instanceof Uint8Array ? chunk : new TextEncoder().encode(String(chunk)));
  if (content instanceof Uint8Array) return [content];
  return [new TextEncoder().encode(String(content))];
}

function pdfEscape(value) {
  return String(value || "")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)")
    .replace(/[^\x09\x0a\x0d\x20-\x7e]/g, "?");
}

function numberForPdf(value) {
  return Number(value).toFixed(2).replace(/\.00$/, "");
}

function isZipBytes(bytes) {
  return bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04;
}

function zipStoredFiles(files) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.path);
    const dataBytes = normalizeBytes(file.data);
    const crc = crc32(dataBytes);
    const { dosTime, dosDate } = zipDosDate(new Date());

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const localView = new DataView(localHeader.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0, true);
    localView.setUint16(8, 0, true);
    localView.setUint16(10, dosTime, true);
    localView.setUint16(12, dosDate, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, dataBytes.length, true);
    localView.setUint32(22, dataBytes.length, true);
    localView.setUint16(26, nameBytes.length, true);
    localView.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, dataBytes);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(centralHeader.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint16(12, dosTime, true);
    centralView.setUint16(14, dosDate, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, dataBytes.length, true);
    centralView.setUint32(24, dataBytes.length, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint16(30, 0, true);
    centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true);
    centralView.setUint16(36, 0, true);
    centralView.setUint32(38, 0, true);
    centralView.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + dataBytes.length;
  }

  const centralStart = offset;
  const centralSize = centralParts.reduce((total, part) => total + part.length, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(4, 0, true);
  endView.setUint16(6, 0, true);
  endView.setUint16(8, files.length, true);
  endView.setUint16(10, files.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, centralStart, true);
  endView.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, end], { type: "application/zip" });
}

function unzipStoredFiles(bytes) {
  const decoder = new TextDecoder();
  const files = new Map();
  let offset = 0;

  while (offset + 30 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset);
    const signature = view.getUint32(0, true);
    if (signature !== 0x04034b50) break;

    const compression = view.getUint16(8, true);
    if (compression !== 0) throw new Error("This .aictx uses compressed ZIP entries this importer cannot read yet.");

    const compressedSize = view.getUint32(18, true);
    const fileNameLength = view.getUint16(26, true);
    const extraLength = view.getUint16(28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + fileNameLength + extraLength;
    const dataEnd = dataStart + compressedSize;
    const name = decoder.decode(bytes.slice(nameStart, nameStart + fileNameLength));

    files.set(name, bytes.slice(dataStart, dataEnd));
    offset = dataEnd;
  }

  return files;
}

function normalizeBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new TextEncoder().encode(String(data || ""));
}

function zipDosDate(date) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { dosTime, dosDate };
}

let crcTable = null;

function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
      let value = index;
      for (let bit = 0; bit < 8; bit += 1) {
        value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
      }
      crcTable[index] = value >>> 0;
    }
  }

  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function buildResumePrompt(capsule) {
  const target = targetPlatform.value || "generic";
  const handoff = capsule.handoff || "No handoff summary was included.";
  const transcript = Array.isArray(capsule.transcript) ? capsule.transcript : [];
  const originals = Array.isArray(capsule.originalImages) ? capsule.originalImages : [];
  const recentTranscript = transcript.slice(-12).map((message) => {
    return "### " + String(message.role || "unknown").toUpperCase() + "\n" + String(message.text || "");
  }).join("\n\n");
  const imageSummary = originals.length
    ? originals.slice(0, 30).map((image) => {
      const label = image.label || image.url || "No label";
      return "- " + image.id + " (" + image.width + "x" + image.height + ", file: " + image.filePath + "): " + String(label).slice(0, 240);
    }).join("\n")
    : "No image assets were included.";

  return [
    "You are continuing work from an AI Context Bridge capsule.",
    "Target platform: " + target,
    "",
    "Read the handoff carefully, preserve decisions already made, and continue from the current state instead of restarting.",
    "",
    handoff,
    "",
    "# Recent Transcript",
    recentTranscript || "No transcript messages were included.",
    "",
    "# Image Assets",
    imageSummary,
    "",
    "The extension should upload the files from `images/` as native image attachments. Inspect those uploaded image attachments as the visual source of truth.",
    "",
    "# Instruction",
    "Acknowledge the imported context briefly, then proceed with the next useful step."
  ].join("\n");
}

function buildChatImportPayload(imported, prompt) {
  const capsule = imported.capsule || {};
  const files = imported.files || new Map();
  const images = Array.isArray(capsule.originalImages) ? capsule.originalImages : [];
  const attachments = [];

  for (const image of images) {
    if (!image.filePath || !files.has(image.filePath)) continue;
    const bytes = files.get(image.filePath);
    const mimeType = image.mimeType || normalizeImageMime("", image.filePath);
    attachments.push({
      name: image.filePath.split("/").pop() || image.id || "image",
      mimeType,
      dataUrl: "data:" + mimeType + ";base64," + bytesToBase64(bytes)
    });
  }

  return {
    prompt,
    attachments
  };
}

async function sendImportToChat(tabId, payload) {
  try {
    return await chrome.tabs.sendMessage(tabId, {
      type: "AICB_IMPORT_TO_CHAT",
      payload
    });
  } catch (_error) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content-script.js"]
    });
    return chrome.tabs.sendMessage(tabId, {
      type: "AICB_IMPORT_TO_CHAT",
      payload
    });
  }
}

function setExportButtonsDisabled(disabled) {
  [exportButton, exportTextButton, exportImagesButton]
    .filter(Boolean)
    .forEach((button) => {
      button.disabled = disabled;
    });
}

function downloadCapsuleBlob(capsule, blob, suffix) {
  const sourceName = slugify(capsule.source && (capsule.source.title || capsule.source.platformName));
  const date = new Date().toISOString().slice(0, 10);
  const modeSuffix = suffix ? "-" + suffix : "";
  downloadBlob(blob, sourceName + modeSuffix + "-" + date + ".aictx");
}

async function exportCurrentChat(includeImages) {
  setExportButtonsDisabled(true);
  setStatus(includeImages ? "Exporting images" : "Exporting text");

  try {
    const tab = await getActiveTab();
    const response = await requestExtraction(tab.id);
    if (!response || !response.ok) throw new Error(response && response.error ? response.error : "Could not extract chat context.");

    const capsule = response.capsule;
    capsule.export = {
      targetPlatform: targetPlatform.value,
      exportedBy: "AI Context Bridge browser extension",
      version: "0.1.0",
      includeImages: Boolean(includeImages)
    };

    if (!includeImages) {
      capsule.capture = capsule.capture || {};
      capsule.capture.originalImageCount = 0;
      capsule.capture.visualDetailCount = 0;
      capsule.capture.renderedScreenshotCount = 0;
      const blob = buildTextOnlyAictxBundle(capsule);
      downloadCapsuleBlob(capsule, blob, "text");
      setStatus("Exported");
      return;
    }

    let networkResult = { images: [] };
    let originalImages = [];

    try {
      setStatus("Network");
      await startNetworkCapture(tab.id);
      originalImages = await collectOriginalImages(tab);
    } finally {
      networkResult = await stopNetworkCapture(tab.id).catch((error) => {
        console.warn("Network capture stop failed", error);
        return { images: [] };
      });
    }

    const networkOriginals = await networkCapturedImagesToOriginals(networkResult.images || []);
    const transcriptOriginals = await collectTranscriptImageOriginals(capsule);
    originalImages = await prepareOriginalImagesForBundle([
      ...networkOriginals,
      ...transcriptOriginals,
      ...originalImages
    ], MAX_ORIGINAL_IMAGES);

    capsule.capture = capsule.capture || {};
    capsule.capture.originalImageCount = originalImages.length;
    capsule.capture.networkImageCount = networkOriginals.length;
    capsule.capture.loadedResourceImageCount = 0;
    capsule.capture.loadedResourceCandidateCount = getLoadedImageResources(capsule).length;
    capsule.capture.transcriptFetchedImageCount = transcriptOriginals.length;
    capsule.capture.visualDetailCount = 0;
    capsule.capture.renderedScreenshotCount = 0;
    capsule.originalImages = originalImages.map((image) => ({
      id: image.id,
      label: image.label,
      url: image.url,
      width: image.width,
      height: image.height,
      scaledFromWidth: image.scaledFromWidth,
      scaledFromHeight: image.scaledFromHeight,
      scaledTo1080p: Boolean(image.scaledTo1080p),
      mimeType: image.mimeType,
      byteSize: image.byteSize,
      source: image.source,
      sourceKey: image.sourceKey,
      thumbnailWidth: image.thumbnailWidth,
      thumbnailHeight: image.thumbnailHeight
    }));

    const blob = await buildAictxBundle(capsule, originalImages);
    downloadCapsuleBlob(capsule, blob, "images");
    setStatus("Exported");
  } catch (error) {
    console.error(error);
    setStatus("Failed");
    alert(error.message || String(error));
  } finally {
    setExportButtonsDisabled(false);
  }
}

if (exportButton) {
  exportButton.addEventListener("click", () => exportCurrentChat(true));
}

if (exportTextButton) {
  exportTextButton.addEventListener("click", () => exportCurrentChat(false));
}

if (exportImagesButton) {
  exportImagesButton.addEventListener("click", () => exportCurrentChat(true));
}

importFile.addEventListener("change", async () => {
  const [file] = importFile.files || [];
  if (!file) return;

  setStatus("Importing");
  if (copyPromptButton) copyPromptButton.disabled = true;
  importIntoChatButton.disabled = true;

  try {
    const imported = await decodeCapsulePackage(file);
    const capsule = imported.capsule;
    currentImportPackage = imported;
    currentResumePrompt = buildResumePrompt(capsule);
    if (promptPreview) promptPreview.value = currentResumePrompt;
    if (preview) preview.hidden = false;
    if (copyPromptButton) copyPromptButton.disabled = false;
    importIntoChatButton.disabled = false;
    setStatus("Imported");
  } catch (error) {
    console.error(error);
    currentImportPackage = null;
    setStatus("Failed");
    alert("Could not import capsule: " + (error.message || String(error)));
  }
});

importIntoChatButton.addEventListener("click", async () => {
  if (!currentImportPackage || !currentResumePrompt) return;
  importIntoChatButton.disabled = true;
  setStatus("Uploading");

  try {
    const tab = await getActiveTab();
    const payload = buildChatImportPayload(currentImportPackage, currentResumePrompt);
    const response = await sendImportToChat(tab.id, payload);
    if (!response || !response.ok) throw new Error(response && response.error ? response.error : "Could not import into this chat.");
    setStatus("Uploaded");
  } catch (error) {
    console.error(error);
    setStatus("Failed");
    alert(error.message || String(error));
  } finally {
    importIntoChatButton.disabled = false;
  }
});

if (copyPromptButton) {
  copyPromptButton.addEventListener("click", async () => {
    if (!currentResumePrompt) return;
    await navigator.clipboard.writeText(currentResumePrompt);
    setStatus("Copied");
  });
}
