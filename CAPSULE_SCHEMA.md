# Capsule Schema

Current format:

```text
ai-context-bridge/capsule@1
```

Browser exports now use ZIP-compatible bundles named `.aictx`. Text-only exports contain handoff and transcript data. Image exports add directly fetched image files from opened chat previews, network responses, already-loaded browser resources, and transcript image URLs.

Legacy importers should still accept old `.aictx.zip`, `.aictx` gzip-compressed JSON, and plain JSON for debugging.

## Browser Bundle Layout

Text-only export:

```text
README.md
manifest.json
handoff.md
transcript.md
transcript.json
```

Image export:

```text
README.md
manifest.json
handoff.md
transcript.md
image-inventory.md
image-index.html
images/
  original-001.png
  original-002.webp
```

Older `.aictx.zip` packages used this layout:

```text
handoff.md
manifest.json
transcript.md
images/
```

## Common Fields

```json
{
  "format": "ai-context-bridge/capsule@1",
  "kind": "browser-chat",
  "createdAt": "2026-05-09T00:00:00.000Z",
  "source": {},
  "capture": {},
  "handoff": ""
}
```

## Browser Chat Capsule

```json
{
  "kind": "browser-chat",
  "source": {
    "platformId": "chatgpt",
    "platformName": "ChatGPT / Codex",
    "url": "https://chatgpt.com/...",
    "title": "Chat title",
    "userAgent": "..."
  },
  "capture": {
    "messageCount": 10,
    "imageCount": 2,
    "originalImageCount": 2,
    "networkImageCount": 2,
    "loadedResourceImageCount": 1,
    "transcriptFetchedImageCount": 2,
    "transcriptImageReferenceCount": 2,
    "missingImageSourceCount": 0,
    "lowResolutionOriginalCount": 0,
    "visualDetailCount": 0,
    "renderedScreenshotCount": 0,
    "selectedText": ""
  },
  "transcript": [
    {
      "id": "m_0001",
      "role": "user",
      "text": "Message text",
      "codeBlocks": [],
      "images": [
        {
          "id": "m_0001_img_001",
          "ownerId": "m_0001",
          "url": "https://example.com/image.png",
          "alt": "Image alt text",
          "width": 512,
          "height": 512,
          "nearbyText": "Text near the image"
        }
      ]
    }
  ],
  "originalImages": [
    {
      "id": "original_001",
      "url": "https://example.com/original.png",
      "filePath": "images/original-001.png",
      "width": 1440,
      "height": 1080,
      "scaledTo1080p": true,
      "scaledFromWidth": 8192,
      "scaledFromHeight": 6144,
      "mimeType": "image/png",
      "source": "debugger-network-url"
    }
  ],
  "imageDiagnostics": {
    "transcriptImageReferenceCount": 2,
    "loadedImageResourceCount": 4,
    "transcriptImageSourceKeys": ["blob:example"],
    "loadedImageSourceKeys": ["blob:example"],
    "capturedImageSourceKeys": ["blob:example"],
    "missingImageSourceKeys": [],
    "lowResolutionOriginals": []
  },
  "handoff": "# AI Context Bridge Handoff..."
}
```

The `images/` files are the preferred visual channel. A destination importer should unpack the bundle and upload those files as native image attachments.

## Compatibility Rules

- Readers should ignore unknown fields.
- Writers should include `handoff` even when raw context is also present.
- Writers should clearly state truncation limits inside `handoff`.
- Importers should never assume hidden model state exists in the capsule.
