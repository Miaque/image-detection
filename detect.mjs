#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import dns from "node:dns";
import { ProxyAgent } from "undici";


// 强制 IPv4 优先（对很多网络环境能直接解决 undici fetch failed）
dns.setDefaultResultOrder("ipv4first");

// ---------- CLI ----------
function parseArgs(argv) {
  const args = { input: null, json: false, mime: null, ping: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--input") args.input = argv[++i];
    else if (a === "--json") args.json = true;
    else if (a === "--mime") args.mime = argv[++i];
    else if (a === "--ping") args.ping = true;
  }
  if (!args.input && !args.ping) throw new Error('Missing --input "<path_or_url_or_base64>" or use --ping');
  return args;
}

function isUrl(s) {
  return /^https?:\/\//i.test(s);
}
function isDataUrl(s) {
  return /^data:[^;]+;base64,/i.test(s);
}
function looksLikeBase64(s) {
  // 简单启发式：长字符串且主要是 base64 字符
  if (s.length < 200) return false;
  return /^[A-Za-z0-9+/=\s]+$/.test(s);
}

function guessMime(filePathOrUrl) {
  const ext = path.extname(filePathOrUrl.split("?")[0]).toLowerCase();
  switch (ext) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".bmp":
      return "image/bmp";
    case ".tiff":
    case ".tif":
      return "image/tiff";
    default:
      return "application/octet-stream";
  }
}
function mimeToExt(mime) {
  switch (mime) {
    case "image/jpeg":
      return ".jpg";
    case "image/png":
      return ".png";
    case "image/webp":
      return ".webp";
    case "image/gif":
      return ".gif";
    case "image/bmp":
      return ".bmp";
    case "image/tiff":
      return ".tiff";
    default:
      return "";
  }
}

function getProxy() {
  return (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    ""
  );
}

function getDispatcher() {
  const proxy = getProxy();
  if (!proxy) return undefined;
  return new ProxyAgent(proxy);
}

async function fetchWithEnv(url, init = {}) {
  const dispatcher = getDispatcher();
  return fetch(url, { ...init, dispatcher });
}

async function downloadToTemp(url) {
  const res = await fetchWithEnv(url);
  if (!res.ok) throw new Error(`Download failed: ${res.status} ${res.statusText}`);
  const buf = Buffer.from(await res.arrayBuffer());

  const mime = res.headers.get("content-type")?.split(";")[0]?.trim() || guessMime(url);
  const ext = mimeToExt(mime) || path.extname(url.split("?")[0]) || ".img";

  const tmpPath = path.join(
    os.tmpdir(),
    `aiimg_${Date.now()}_${crypto.randomBytes(4).toString("hex")}${ext}`
  );
  await fs.writeFile(tmpPath, buf);
  return { tmpPath, mime };
}

async function readFileAsBase64(p) {
  const buf = await fs.readFile(p);
  return buf.toString("base64");
}

function parseDataUrl(dataUrl) {
  const m = dataUrl.match(/^data:([^;]+);base64,(.*)$/i);
  if (!m) throw new Error("Invalid data URL");
  return { mime: m[1], b64: m[2] };
}

// ---------- Gemini ----------
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";

function buildDetectorPrompt() {
  return [
    "你是图像取证分析助手。请判断这张图片是否“可能”为AI生成。",
    "要求：",
    "1) 输出必须是严格JSON（不要markdown，不要多余文本）。",
    "2) 字段：ai_generated_probability(0~1), verdict(likely_ai/uncertain/likely_real),",
    "   evidence{visual_artifacts[], prompt_like_patterns[], confidence_rationale},",
    "   notes[]。",
    "3) 若不确定，verdict=uncertain，并在notes说明原因（低分辨率、强压缩、遮挡、二次编辑、截图再压缩等）。",
    "4) 证据要具体：例如手部/文字畸变、重复纹理、边缘光晕、过度平滑、非自然景深等（如存在）。",
    "5) 不要臆测具体生成器，除非有非常明显的线索；可以用“可能/疑似”。",
  ].join("\n");
}

async function geminiGenerate({ apiKey, model, imageB64, mime }) {
  const url = `${GEMINI_BASE}/models/${model}:generateContent`;
  const body = {
    contents: [
      {
        parts: [
          { text: buildDetectorPrompt() },
          { inlineData: { mimeType: mime, data: imageB64 } },
        ],
      },
    ],
  };

  const res = await fetchWithEnv(url, {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`Gemini API error: ${res.status} ${res.statusText}\n${txt}`);
  }
  return res.json();
}

function extractText(resp) {
  const cand = resp?.candidates?.[0];
  const parts = cand?.content?.parts;
  const text = parts?.[0]?.text;
  return typeof text === "string" ? text.trim() : "";
}

async function geminiForceJson({ apiKey, model, badText }) {
  const url = `${GEMINI_BASE}/models/${model}:generateContent`;
  const prompt = [
    "把下面内容转换为严格JSON，只输出JSON本体（不要markdown/不要解释）。",
    "---BEGIN---",
    badText,
    "---END---",
    'JSON schema: {"ai_generated_probability":0.0,"verdict":"uncertain","evidence":{"visual_artifacts":[],"prompt_like_patterns":[],"confidence_rationale":""},"notes":[]}',
  ].join("\n");

  const body = { contents: [{ parts: [{ text: prompt }] }] };

  const res = await fetchWithEnv(url, {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`Gemini JSON-fix error: ${res.status} ${res.statusText}\n${txt}`);
  }

  const j = await res.json();
  const t = extractText(j);
  return JSON.parse(t);
}

function normalizeOutput(out, model) {
  if (typeof out !== "object" || out === null) out = {};
  if (typeof out.ai_generated_probability !== "number") out.ai_generated_probability = 0.5;
  out.ai_generated_probability = Math.min(1, Math.max(0, out.ai_generated_probability));

  if (!["likely_ai", "uncertain", "likely_real"].includes(out.verdict)) out.verdict = "uncertain";

  if (typeof out.evidence !== "object" || out.evidence === null) {
    out.evidence = { visual_artifacts: [], prompt_like_patterns: [], confidence_rationale: "" };
  } else {
    if (!Array.isArray(out.evidence.visual_artifacts)) out.evidence.visual_artifacts = [];
    if (!Array.isArray(out.evidence.prompt_like_patterns)) out.evidence.prompt_like_patterns = [];
    if (typeof out.evidence.confidence_rationale !== "string") out.evidence.confidence_rationale = "";
  }
  if (!Array.isArray(out.notes)) out.notes = [];
  out.model = model;
  return out;
}

function errorJson(code, message, extra = {}) {
  return {
    error: { code, message, ...extra },
    ai_generated_probability: 0.5,
    verdict: "uncertain",
    evidence: { visual_artifacts: [], prompt_like_patterns: [], confidence_rationale: "" },
    notes: ["Detector failed; returning uncertain."],
    model: process.env.GEMINI_MODEL || "unknown",
  };
}

async function pingGemini(apiKey, model) {
  const url = `${GEMINI_BASE}/models/${model}:generateContent`;
  const body = { contents: [{ parts: [{ text: "输出 OK" }] }] };

  const res = await fetchWithEnv(url, {
    method: "POST",
    headers: { "x-goog-api-key": apiKey, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  return { ok: res.ok, status: res.status, statusText: res.statusText, text: await res.text().catch(() => "") };
}

// ---------- main ----------
async function main() {
  const args = parseArgs(process.argv);

  const apiKey = process.env.GEMINI_API_KEY;
  const model = process.env.GEMINI_MODEL || "gemini-1.5-flash-latest";
  const proxy = getProxy();

  if (!apiKey) {
    const out = errorJson("NO_API_KEY", "Missing env GEMINI_API_KEY", { proxy });
    process.stdout.write(JSON.stringify(out, null, args.json ? 0 : 2) + "\n");
    process.exit(2);
  }

  if (args.ping) {
    try {
      const r = await pingGemini(apiKey, model);
      process.stdout.write(JSON.stringify({ ping: r, model, proxy }, null, args.json ? 0 : 2) + "\n");
      process.exit(r.ok ? 0 : 2);
    } catch (e) {
      const out = errorJson("PING_FAILED", String(e?.message || e), { stack: e?.stack, cause: String(e?.cause || "") , proxy });
      process.stdout.write(JSON.stringify(out, null, args.json ? 0 : 2) + "\n");
      process.exit(2);
    }
  }

  let tmpPath = null;
  try {
    let mime = args.mime || null;
    let imageB64 = null;

    if (isDataUrl(args.input)) {
      const parsed = parseDataUrl(args.input);
      mime = parsed.mime;
      imageB64 = parsed.b64;
    } else if (isUrl(args.input)) {
      const dl = await downloadToTemp(args.input);
      tmpPath = dl.tmpPath;
      mime = mime || dl.mime;
      imageB64 = await readFileAsBase64(tmpPath);
    } else if (looksLikeBase64(args.input)) {
      if (!mime) {
        const out = errorJson("MISSING_MIME", 'Raw base64 input requires --mime "image/png" (or use data:...;base64,...)', { proxy });
        process.stdout.write(JSON.stringify(out, null, args.json ? 0 : 2) + "\n");
        process.exit(2);
      }
      imageB64 = args.input.replace(/\s+/g, "");
    } else {
      mime = mime || guessMime(args.input);
      imageB64 = await readFileAsBase64(args.input);
    }

    const resp = await geminiGenerate({ apiKey, model, imageB64, mime: mime || "application/octet-stream" });
    const text = extractText(resp);

    let out;
    try {
      out = JSON.parse(text);
    } catch {
      try {
        out = await geminiForceJson({ apiKey, model, badText: text });
      } catch {
        // 仍失败：直接返回 uncertain
        out = {
          ai_generated_probability: 0.5,
          verdict: "uncertain",
          evidence: { visual_artifacts: [], prompt_like_patterns: [], confidence_rationale: "" },
          notes: ["Model output was not valid JSON; returning uncertain."],
        };
      }
    }

    out = normalizeOutput(out, model);
    process.stdout.write(JSON.stringify(out, null, args.json ? 0 : 2) + "\n");
  } catch (e) {
    const out = errorJson("RUNTIME_ERROR", String(e?.message || e), {
      stack: e?.stack,
      cause: e?.cause ? String(e.cause) : undefined,
      proxy,
    });
    process.stdout.write(JSON.stringify(out, null, args.json ? 0 : 2) + "\n");
    process.exit(2);
  } finally {
    if (tmpPath) await fs.unlink(tmpPath).catch(() => {});
  }
}

main();
