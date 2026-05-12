# AI Context Bridge Web Plugin

AI Context Bridge is a Chrome-compatible browser extension for moving AI chat context between tools like ChatGPT, Claude, Gemini, Kimi, Codex, and other web chat interfaces.

It exports the current chat into a portable `.aictx` file. The image export mode also packages high-resolution source images where the source platform exposes them to the browser, so visual design references can travel with the written conversation instead of becoming tiny screenshots.

## What It Does

- Exports visible AI chat context into a single `.aictx` bundle.
- Offers two export modes:
  - `Export context` for a fast text-only handoff.
  - `Export with images` for a slower bundle that includes image files.
- Fetches original or best-available image assets directly from browser-accessible chat resources.
- Filters common UI assets like icons and avatars.
- Deduplicates repeated images and keeps the strongest available version.
- Downscales very large images into a practical 1080p frame for reliable upload.
- Imports `.aictx`, `.aictx.zip`, and compatible JSON capsules into the current AI chat.
- Uses a custom animated bridge-style extension icon.

## Install Locally

1. Open Chrome or Brave.
2. Go to `chrome://extensions`.
3. Enable Developer Mode.
4. Click `Load unpacked`.
5. Select the `browser-extension` folder from this repo.

Then open an AI chat, click the AI Context Bridge icon, and choose either `Export context` or `Export with images`.

## Image Export Notes

For image-heavy chats, scroll through the relevant conversation first so the platform loads the message content. The extension uses browser-visible URLs, loaded resources, and platform-specific image variants to package the best images it can access.

Some platforms may still restrict original files behind private or short-lived URLs. In those cases, the bundle includes diagnostics in `manifest.json` so missing or low-resolution captures are visible during testing.

## Capsule Format

The recommended export is:

```text
chat-title-2026-05-12.aictx
```

That file is ZIP-compatible and can contain:

```text
README.md
manifest.json
handoff.md
transcript.md
transcript.json
image-inventory.md
image-index.html
images/
```

See [CAPSULE_SCHEMA.md](CAPSULE_SCHEMA.md) for the working schema.

## Privacy

The extension is designed as a local browser tool. It does not include a backend service, analytics SDK, or embedded API keys. Exported `.aictx` files can contain private chat text and images, so only share files intentionally.

## Development

After editing extension files, return to `chrome://extensions` and click reload on AI Context Bridge before testing again.
