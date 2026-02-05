---
name: image-detector
description: Detect whether an image is AI-generated using Gemini Vision via shell command (node). Returns strict JSON probability + evidence. Supports local path / URL / base64.
metadata:
  openclaw:
    emoji: "🧪"
    bins:
      - node
    env:
      - GEMINI_API_KEY
      - GEMINI_MODEL
---

# AI Image Detector (Gemini, Node.js)

## Use cases
- User asks: “这图是不是 AI 生成的/是不是 Midjourney/SD 做的？”
- Need a probability estimate + evidence, not a definitive claim.

## Inputs
One of:
1) Local file path: /path/to/image.jpg
2) URL: https://...
3) Base64: data:<mime>;base64,<...>  OR  raw base64 with --mime

## Command
Prefer JSON-only output:
- node detect.mjs --input "<path_or_url_or_base64>" --json
Optional:
- --mime "image/png"  (required if raw base64 is provided without data: prefix)

## Output (STRICT JSON)
{
  "ai_generated_probability": 0.0-1.0,
  "verdict": "likely_ai" | "uncertain" | "likely_real",
  "evidence": {
    "visual_artifacts": string[],
    "prompt_like_patterns": string[],
    "confidence_rationale": string
  },
  "notes": string[],
  "model": string
}

## Interpretation policy (agent)
- If probability >= 0.80 => likely_ai
- If probability <= 0.20 => likely_real
- Otherwise => uncertain
Always communicate uncertainty and limits.

## Privacy / Safety
- The image content is sent to Gemini API. If user indicates the image is sensitive, ask before uploading, or return uncertain with notes.
