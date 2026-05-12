(function () {
  const PLATFORM_RULES = [
    {
      id: "chatgpt",
      name: "ChatGPT / Codex",
      hostMatches: ["chatgpt.com", "chat.openai.com", "codex.openai.com"],
      selectors: ["[data-message-author-role]"],
      roleFor(node) {
        return node.getAttribute("data-message-author-role") || "unknown";
      }
    },
    {
      id: "claude",
      name: "Claude",
      hostMatches: ["claude.ai"],
      selectors: [
        "[data-testid='user-message']",
        "[data-is-streaming]",
        ".font-claude-message",
        "[class*='message']"
      ],
      roleFor(node) {
        const testId = node.getAttribute("data-testid") || "";
        if (testId.includes("user")) return "user";
        return "assistant";
      }
    },
    {
      id: "gemini",
      name: "Gemini",
      hostMatches: ["gemini.google.com"],
      selectors: [
        "user-query",
        "model-response",
        ".query-text",
        ".model-response-text",
        "[class*='conversation']"
      ],
      roleFor(node) {
        const tag = node.tagName.toLowerCase();
        const className = String(node.className || "");
        if (tag.includes("user") || className.includes("query")) return "user";
        return "assistant";
      }
    },
    {
      id: "kimi",
      name: "Kimi",
      hostMatches: ["kimi.moonshot.cn", "kimi.com"],
      selectors: [
        "[class*='message']",
        "[class*='chat']"
      ],
      roleFor(node) {
        const text = String(node.className || "").toLowerCase();
        if (text.includes("user") || text.includes("human")) return "user";
        if (text.includes("assistant") || text.includes("bot")) return "assistant";
        return "unknown";
      }
    }
  ];

  const GENERIC_SELECTORS = [
    "article",
    "[data-message-author-role]",
    "[data-testid*='message']",
    "[class*='message']",
    "[class*='chat-message']",
    "[class*='conversation']"
  ];

  function detectPlatform() {
    const host = location.hostname.toLowerCase();
    return PLATFORM_RULES.find((rule) => {
      return rule.hostMatches.some((match) => host === match || host.endsWith("." + match));
    }) || {
      id: "generic",
      name: "Generic chat",
      selectors: GENERIC_SELECTORS,
      roleFor: inferRole
    };
  }

  function inferRole(node) {
    const source = [
      node.getAttribute("data-message-author-role"),
      node.getAttribute("aria-label"),
      node.getAttribute("data-testid"),
      node.className,
      node.id
    ].join(" ").toLowerCase();

    if (source.includes("user") || source.includes("human") || source.includes("prompt")) return "user";
    if (source.includes("assistant") || source.includes("model") || source.includes("bot") || source.includes("response")) return "assistant";
    return "unknown";
  }

  function cleanText(value) {
    return String(value || "")
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{4,}/g, "\n\n\n")
      .trim();
  }

  function isUsefulMessage(text) {
    if (!text || text.length < 2) return false;
    const lower = text.toLowerCase();
    if (lower === "copy" || lower === "edit" || lower === "share") return false;
    return true;
  }

  function toAbsoluteUrl(value) {
    if (!value) return "";

    try {
      return new URL(value, location.href).href;
    } catch (_error) {
      return String(value);
    }
  }

  function pushUniqueUrl(list, value) {
    const url = toAbsoluteUrl(value);
    if (url && !list.includes(url)) list.push(url);
  }

  function parseSrcset(value) {
    return String(value || "")
      .split(",")
      .map((entry) => entry.trim().split(/\s+/)[0])
      .filter(Boolean);
  }

  function collectImageCandidateUrls(image) {
    const urls = [];
    pushUniqueUrl(urls, image.currentSrc);
    pushUniqueUrl(urls, image.src);

    for (const url of parseSrcset(image.getAttribute("srcset"))) {
      pushUniqueUrl(urls, url);
    }

    const candidateAttrs = [
      "data-src",
      "data-original",
      "data-origin",
      "data-preview",
      "data-url",
      "data-full",
      "data-full-src",
      "data-actualsrc",
      "data-download-url"
    ];

    for (const attr of candidateAttrs) {
      pushUniqueUrl(urls, image.getAttribute(attr));
    }

    const link = image.closest("a[href]");
    if (link) pushUniqueUrl(urls, link.getAttribute("href"));

    return urls;
  }

  function isVisibleImage(image) {
    const rect = image.getBoundingClientRect();
    const style = window.getComputedStyle(image);

    return style.display !== "none" &&
      style.visibility !== "hidden" &&
      rect.width >= 12 &&
      rect.height >= 12 &&
      Boolean(image.currentSrc || image.src);
  }

  function snapshotImageDataUrl(image) {
    const source = image.currentSrc || image.src || "";
    if (source.startsWith("data:")) return source;
    if (!source.startsWith("blob:")) return "";
    if (!image.naturalWidth || !image.naturalHeight) return "";

    try {
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      return canvas.toDataURL("image/png");
    } catch (_error) {
      return "";
    }
  }

  function collectImages(root, ownerId, nearbyText) {
    return Array.from(root.querySelectorAll("img"))
      .filter(isVisibleImage)
      .map((image, index) => {
        const source = image.currentSrc || image.src;
        const candidateUrls = collectImageCandidateUrls(image);
        const id = ownerId + "_img_" + String(index + 1).padStart(3, "0");

        return {
          id,
          ownerId,
          url: toAbsoluteUrl(source),
          src: source,
          candidateUrls,
          alt: image.getAttribute("alt") || "",
          title: image.getAttribute("title") || "",
          width: Math.round(image.getBoundingClientRect().width),
          height: Math.round(image.getBoundingClientRect().height),
          naturalWidth: image.naturalWidth || null,
          naturalHeight: image.naturalHeight || null,
          nearbyText: cleanText(nearbyText).slice(0, 1200),
          dataUrl: snapshotImageDataUrl(image) || undefined
        };
      });
  }

  function isLikelyImageResource(url) {
    const value = String(url || "");
    return /\.(png|jpe?g|webp|gif|bmp|svg|avif)([?#]|$)/i.test(value) ||
      /kimi-fs[/]files[/]blob/i.test(value) ||
      /\/apiv2-files\/sign-obj\//i.test(value) ||
      /image/i.test(value);
  }

  function collectLoadedImageResources() {
    if (!performance || typeof performance.getEntriesByType !== "function") return [];

    const resources = performance.getEntriesByType("resource")
      .filter((entry) => isLikelyImageResource(entry.name))
      .map((entry) => ({
        url: entry.name,
        initiatorType: entry.initiatorType || "",
        transferSize: entry.transferSize || 0,
        encodedBodySize: entry.encodedBodySize || 0,
        decodedBodySize: entry.decodedBodySize || 0
      }));
    const seen = new Set();

    return resources.filter((entry) => {
      if (!entry.url || seen.has(entry.url)) return false;
      seen.add(entry.url);
      return true;
    }).slice(0, 240);
  }

  function collectMessages(platform) {
    const nodes = platform.selectors.flatMap((selector) => Array.from(document.querySelectorAll(selector)));
    const candidates = nodes.filter((node, index) => {
      if (!node || nodes.indexOf(node) !== index) return false;
      const text = cleanText(node.innerText || node.textContent);
      const hasImages = Array.from(node.querySelectorAll("img")).some(isVisibleImage);
      if (!isUsefulMessage(text) && !hasImages) return false;

      const childCandidate = nodes.some((other) => {
        if (other === node || !node.contains(other)) return false;
        const childText = cleanText(other.innerText || other.textContent);
        const childHasImages = Array.from(other.querySelectorAll("img")).some(isVisibleImage);
        return (childText.length > 40 && text.includes(childText)) || childHasImages;
      });

      return !childCandidate;
    });
    const seen = new Set();
    const messages = [];

    for (const node of candidates) {
      const text = cleanText(node.innerText || node.textContent);
      const messageId = "m_" + String(messages.length + 1).padStart(4, "0");
      const images = collectImages(node, messageId, text);
      if (!isUsefulMessage(text) && images.length === 0) continue;
      const seenKey = text + "::" + images.map((image) => image.url).join(",");
      if (seen.has(seenKey)) continue;
      if (text && messages.some((message) => message.text.includes(text) && message.text.length > text.length)) continue;

      seen.add(seenKey);
      messages.push({
        id: messageId,
        role: platform.roleFor(node),
        text,
        codeBlocks: Array.from(node.querySelectorAll("pre, code"))
          .map((codeNode) => cleanText(codeNode.innerText || codeNode.textContent))
          .filter(Boolean),
        images
      });
    }

    if (messages.length > 0) return messages;

    const bodyText = cleanText(document.body.innerText);
    const fallbackImages = collectImages(document.body, "m_0001", bodyText);
    return bodyText || fallbackImages.length ? [{
      id: "m_0001",
      role: "unknown",
      text: bodyText,
      codeBlocks: Array.from(document.querySelectorAll("pre, code"))
        .map((codeNode) => cleanText(codeNode.innerText || codeNode.textContent))
        .filter(Boolean),
      images: fallbackImages
    }] : [];
  }

  function buildHandoff(messages, platform) {
    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
    const recent = messages.slice(-8).map((message) => {
      return "- " + message.role + ": " + message.text.slice(0, 700);
    }).join("\n");
    const codeBlockCount = messages.reduce((total, message) => total + message.codeBlocks.length, 0);
    const imageCount = messages.reduce((total, message) => total + (message.images ? message.images.length : 0), 0);

    return [
      "# AI Context Bridge Handoff",
      "",
      "## Source",
      "- Platform: " + platform.name,
      "- URL: " + location.href,
      "- Title: " + document.title,
      "- Captured: " + new Date().toISOString(),
      "",
      "## Current Objective",
      lastUser ? lastUser.text.slice(0, 1600) : "No clear user objective was detected from the visible chat.",
      "",
      "## Latest Assistant State",
      lastAssistant ? lastAssistant.text.slice(0, 1600) : "No assistant response was detected from the visible chat.",
      "",
      "## Recent Conversation",
      recent || "No recent messages were detected.",
      "",
      "## Capture Notes",
      "- Visible messages captured: " + messages.length,
      "- Code blocks captured: " + codeBlockCount,
      "- Images discovered: " + imageCount,
      "- This capsule contains visible page context only, not hidden model state."
    ].join("\n");
  }

  function extractContext() {
    const platform = detectPlatform();
    const messages = collectMessages(platform);
    const selectedText = cleanText(window.getSelection && window.getSelection().toString());
    const images = messages.flatMap((message) => message.images || []);
    const loadedImageResources = collectLoadedImageResources();

    return {
      format: "ai-context-bridge/capsule@1",
      kind: "browser-chat",
      createdAt: new Date().toISOString(),
      source: {
        platformId: platform.id,
        platformName: platform.name,
        url: location.href,
        title: document.title,
        userAgent: navigator.userAgent
      },
      capture: {
        messageCount: messages.length,
        imageCount: images.length,
        loadedImageResourceCount: loadedImageResources.length,
        selectedText
      },
      transcript: messages,
      assets: {
        images,
        loadedImageResources
      },
      handoff: buildHandoff(messages, platform)
    };
  }

  function dataUrlToFile(dataUrl, name, mimeType) {
    const value = String(dataUrl || "");
    const comma = value.indexOf(",");
    const meta = value.slice(0, comma);
    const payload = value.slice(comma + 1);
    let bytes;

    if (meta.includes(";base64")) {
      const binary = atob(payload);
      bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
      }
    } else {
      bytes = new TextEncoder().encode(decodeURIComponent(payload));
    }

    return new File([bytes], name, { type: mimeType || "application/octet-stream" });
  }

  function findComposer() {
    const candidates = [
      "textarea",
      "[contenteditable='true']",
      "[role='textbox']",
      ".ProseMirror",
      "[data-testid*='composer'] [contenteditable='true']",
      "[data-testid*='prompt'] [contenteditable='true']"
    ].flatMap((selector) => Array.from(document.querySelectorAll(selector)));

    return candidates
      .filter((node) => {
        const rect = node.getBoundingClientRect();
        const style = window.getComputedStyle(node);
        return style.display !== "none" &&
          style.visibility !== "hidden" &&
          rect.width > 120 &&
          rect.height > 20;
      })
      .sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom)[0] || null;
  }

  function insertPrompt(prompt) {
    const composer = findComposer();
    if (!composer) return false;

    composer.focus();

    if (composer.tagName.toLowerCase() === "textarea" || composer.tagName.toLowerCase() === "input") {
      composer.value = prompt;
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      composer.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }

    composer.textContent = prompt;
    composer.dispatchEvent(new InputEvent("input", {
      bubbles: true,
      inputType: "insertText",
      data: prompt
    }));
    return true;
  }

  function uploadFiles(files) {
    if (!files.length) return { attempted: false, count: 0 };

    const dataTransfer = new DataTransfer();
    files.forEach((file) => dataTransfer.items.add(file));

    const fileInputs = Array.from(document.querySelectorAll("input[type='file']"))
      .filter((input) => !input.disabled);
    const input = fileInputs.find((item) => {
      const accept = String(item.getAttribute("accept") || "").toLowerCase();
      return !accept || accept.includes("image") || accept.includes("*");
    }) || fileInputs[0];

    if (input) {
      input.files = dataTransfer.files;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return { attempted: true, count: files.length, mode: "file-input" };
    }

    const target = findComposer() || document.body;
    const event = new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      dataTransfer
    });
    target.dispatchEvent(event);
    return { attempted: true, count: files.length, mode: "drop-event" };
  }

  function importToChat(payload) {
    const attachments = Array.isArray(payload.attachments) ? payload.attachments : [];
    const files = attachments.map((attachment) => {
      return dataUrlToFile(attachment.dataUrl, attachment.name, attachment.mimeType);
    });
    const upload = uploadFiles(files);
    const inserted = insertPrompt(payload.prompt || "");

    return {
      inserted,
      upload
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message) return false;

    if (message.type === "AICB_IMPORT_TO_CHAT") {
      try {
        sendResponse({ ok: true, result: importToChat(message.payload || {}) });
      } catch (error) {
        sendResponse({ ok: false, error: error.message || String(error) });
      }

      return true;
    }

    if (message.type !== "AICB_EXTRACT") return false;

    try {
      sendResponse({ ok: true, capsule: extractContext() });
    } catch (error) {
      sendResponse({ ok: false, error: error.message || String(error) });
    }

    return true;
  });
})();
