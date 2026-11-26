import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

dns.setDefaultResultOrder('ipv4first');
if (typeof net.setDefaultAutoSelectFamily === 'function') {
  net.setDefaultAutoSelectFamily(false);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const app = express();
const PORT = Number(process.env.PORT || 3001);

app.use(cors());
app.use(express.json({ limit: '15mb' }));

const DIAGNOSIS_SCHEMA_PROMPT = `You are Agri Guard's senior plant pathologist and agronomist.
Analyze the provided image carefully and return ONLY valid JSON matching this exact structure:
{
  "isLeaf": boolean,
  "rejectionReason": string | null,
  "plantCommonName": string,
  "plantScientificName": string,
  "diseaseName": string,
  "isHealthy": boolean,
  "pathogenType": "Fungal" | "Bacterial" | "Viral" | "Oomycete" | "Pest / Mite" | "Nutrient / Abiotic" | "Healthy" | "Non-Plant",
  "severity": "None" | "Low" | "Moderate" | "High" | "Critical",
  "confidence": number,
  "summary": string,
  "observedSymptoms": string[],
  "howToSolve": {
    "immediateActions": string[],
    "organicRemedies": string[],
    "targetedTreatments": string[],
    "recoveryTimeline": string
  },
  "healthyCareAdvice": {
    "watering": string,
    "sunlightAndAirflow": string,
    "soilAndNutrition": string,
    "preventiveChecklist": string[]
  },
  "accuracyNotes": string
}

Rules:
1. First verify whether the image clearly shows a plant leaf or foliage. If it does NOT (e.g., a person, object, blank wall, unreadable blur), set "isLeaf": false, "pathogenType": "Non-Plant", "confidence": 0, and explain clearly in "rejectionReason".
2. Distinguish carefully between fungal/bacterial spots, viral mosaic/curl, nutrient deficiencies, and insect/mite leaf galls or blisters (e.g., raised bumpy galls on hackberry, maple, witch hazel, or oak).
3. Be scientifically honest with "confidence" (0-100). Never blindly report 100% if symptoms overlap, lighting is poor, or multiple diseases look similar. Mention look-alike differentials in "accuracyNotes" if confidence < 92.
4. Give practical, safe, actionable home-garden and farm-ready guidance in "howToSolve" and "healthyCareAdvice" with clear dosages/intervals where appropriate and PPE/label safety reminders for chemical treatments.`;

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'Agri Guard API',
    serverGeminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    defaultModel: process.env.GEMINI_MODEL || 'auto',
  });
});

const ACTIVE_GEMINI_MODELS = [
  'gemini-flash-latest',
  'gemini-flash-lite-latest',
];

let cachedWorkingModel = null;
let cachedWorkingAt = 0;

function scoreGeminiModel(modelName) {
  const name = modelName.replace(/^models\//, '').toLowerCase();
  if (!name.startsWith('gemini')) return -1;
  if (
    name.includes('embedding') ||
    name.includes('tts') ||
    name.includes('image') ||
    name.includes('robotics') ||
    name.includes('aqa') ||
    name.includes('lyria') ||
    name.includes('transcribe') ||
    name.includes('computer-use') ||
    name.includes('deep-research') ||
    name.includes('antigravity') ||
    name.includes('nano-banana')
  ) {
    return -1;
  }

  let score = 10;
  if (name === 'gemini-flash-latest') score += 55;
  if (name === 'gemini-flash-lite-latest') score += 50;
  if (name.includes('3.8-flash')) score += 48;
  if (name.includes('flash')) score += 30;
  if (name.includes('pro')) score += 15;
  if (name.includes('3.5') || name.includes('3.6') || name.includes('2.5') || name.includes('2.0')) score -= 15;
  return score;
}

function httpsJsonRequest(urlString, { method = 'GET', headers = {}, body = null, timeoutMs = 9000 } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const payload = body ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      fn(val);
    };

    const req = https.request(
      {
        hostname: url.hostname,
        port: 443,
        path: url.pathname + url.search,
        method,
        family: 4,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          done(resolve, {
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode || 500,
            text,
          });
        });
      }
    );

    const hardTimer = setTimeout(() => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    req.on('error', (err) => done(reject, err));

    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

async function listAvailableGeminiModels(apiKey) {
  try {
    const resp = await httpsJsonRequest(
      'https://generativelanguage.googleapis.com/v1beta/models',
      {
        method: 'GET',
        headers: { 'x-goog-api-key': apiKey },
        timeoutMs: 8500,
      }
    );
    if (!resp.ok) return [];
    const json = JSON.parse(resp.text);
    const models = Array.isArray(json?.models) ? json.models : [];
    return models
      .filter(
        (m) =>
          Array.isArray(m.supportedGenerationMethods) &&
          m.supportedGenerationMethods.includes('generateContent')
      )
      .map((m) => m.name.replace(/^models\//, ''))
      .filter((name) => scoreGeminiModel(name) > 0)
      .sort((a, b) => scoreGeminiModel(b) - scoreGeminiModel(a));
  } catch {
    return [];
  }
}

async function generateWithGeminiModel(apiKey, modelName, requestBody, useVertexExpress = false) {
  const cleanModel = modelName.replace(/^models\//, '');
  const endpoint = useVertexExpress
    ? `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(cleanModel)}:generateContent`
    : `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`;
  const response = await httpsJsonRequest(endpoint, {
    method: 'POST',
    headers: { 'x-goog-api-key': apiKey },
    body: requestBody,
    timeoutMs: 8500,
  });
  return { response, cleanModel };
}

app.post('/api/analyze', async (req, res) => {
  try {
    const {
      imageBase64,
      mimeType = 'image/jpeg',
      plantHint = '',
      symptomsHint = [],
      pixelMetrics = null,
      clientApiKey = '',
      model = process.env.GEMINI_MODEL || 'auto',
    } = req.body || {};

    if (!imageBase64 || typeof imageBase64 !== 'string') {
      return res.status(400).json({ error: 'Missing imageBase64 payload.' });
    }

    const apiKey = (clientApiKey || process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return res.status(503).json({
        error: 'No Gemini API key configured on server or client.',
        code: 'NO_API_KEY',
      });
    }

    const cleanBase64 = imageBase64.includes(',')
      ? imageBase64.split(',')[1]
      : imageBase64;

    const contextLines = [];
    if (plantHint && plantHint !== 'auto') {
      contextLines.push(`User-reported plant species/crop: ${plantHint}`);
    }
    if (Array.isArray(symptomsHint) && symptomsHint.length > 0) {
      contextLines.push(`User-noted visual clues: ${symptomsHint.join(', ')}`);
    }
    if (pixelMetrics) {
      contextLines.push(
        `Pre-scan optical telemetry: green=${pixelMetrics.healthyGreenPct}%, chlorosis=${pixelMetrics.chlorosisPct}%, necrosis=${pixelMetrics.necrosisPct}%, rust=${pixelMetrics.rustOrangePct}%, powdery=${pixelMetrics.powderyWhitePct}%, sharpness=${pixelMetrics.sharpnessScore}/100.`
      );
    }

    const promptText = [
      DIAGNOSIS_SCHEMA_PROMPT,
      contextLines.length ? `\nAdditional context:\n${contextLines.join('\n')}` : '',
    ].join('\n');

    const requestBody = {
      contents: [
        {
          role: 'user',
          parts: [
            { text: promptText },
            {
              inlineData: {
                mimeType,
                data: cleanBase64,
              },
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.15,
        responseMimeType: 'application/json',
      },
    };

    const cachedFresh =
      cachedWorkingModel && Date.now() - cachedWorkingAt < 10 * 60 * 1000
        ? cachedWorkingModel
        : null;

    const candidates =
      model && model !== 'auto'
        ? [...new Set([model, ...ACTIVE_GEMINI_MODELS])]
        : [...new Set([cachedFresh, ...ACTIVE_GEMINI_MODELS].filter(Boolean))];

    const deadlineAt = Date.now() + 18000;
    let finalResponse = null;
    let usedModel = model;
    let lastErrorStatus = 502;
    let lastErrorBody = '';

    for (const candidate of candidates) {
      if (Date.now() > deadlineAt) break;
      try {
        const attempt = await generateWithGeminiModel(apiKey, candidate, requestBody);
        if (attempt.response.ok) {
          finalResponse = attempt.response;
          usedModel = attempt.cleanModel;
          cachedWorkingModel = usedModel;
          cachedWorkingAt = Date.now();
          break;
        }
        lastErrorStatus = attempt.response.status;
        lastErrorBody = attempt.response.text;

        // Invalid API key: stop immediately instead of retrying other models
        if (attempt.response.status === 401 || attempt.response.status === 403) {
          return res.json({
            engine: 'fallback',
            fallbackReason: `Gemini API key rejected (${attempt.response.status}). Check your key in .env or API Settings.`,
          });
        }
        // Retry next active model on 404 (deprecated), 429 (quota), or 503 (temporary high demand)
      } catch (reqErr) {
        lastErrorStatus = 504;
        lastErrorBody = reqErr?.message || 'Upstream request timed out';
      }
    }

    // If none of the fast active defaults succeeded and budget remains, inspect live /v1beta/models once
    if (!finalResponse && Date.now() + 4000 < deadlineAt) {
      const liveModels = await listAvailableGeminiModels(apiKey);
      const retryList = liveModels.filter((m) => !candidates.includes(m)).slice(0, 2);

      for (const candidate of retryList) {
        if (Date.now() > deadlineAt) break;
        try {
          const attempt = await generateWithGeminiModel(apiKey, candidate, requestBody);
          if (attempt.response.ok) {
            finalResponse = attempt.response;
            usedModel = attempt.cleanModel;
            cachedWorkingModel = usedModel;
            cachedWorkingAt = Date.now();
            break;
          }
          lastErrorStatus = attempt.response.status;
          lastErrorBody = attempt.response.text;
        } catch (reqErr) {
          lastErrorBody = reqErr?.message || 'Upstream request timed out';
        }
      }
    }

    if (!finalResponse) {
      let shortReason = `Gemini servers returned ${lastErrorStatus}`;
      try {
        const parsedErr = JSON.parse(lastErrorBody);
        if (parsedErr?.error?.message) shortReason = parsedErr.error.message;
      } catch {
        if (lastErrorBody) shortReason = lastErrorBody.slice(0, 160);
      }
      return res.json({
        engine: 'fallback',
        fallbackReason: shortReason,
      });
    }

    const data = JSON.parse(finalResponse.text);
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;

    if (!rawText) {
      return res.json({
        engine: 'fallback',
        fallbackReason: 'Vision model returned an empty response.',
      });
    }

    const cleanedJson = rawText
      .trim()
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/\s*```$/i, '');

    const parsed = JSON.parse(cleanedJson);
    return res.json({
      engine: 'gemini-vision',
      model: usedModel,
      diagnosis: parsed,
    });
  } catch (err) {
    console.error('Analyze error:', err);
    return res.json({
      engine: 'fallback',
      fallbackReason: err?.message || 'Unexpected error during cloud analysis.',
    });
  }
});

// Serve built production frontend whenever dist/index.html exists
const distPath = path.join(rootDir, 'dist');
if (process.env.NODE_ENV === 'production' || fs.existsSync(path.join(distPath, 'index.html'))) {
  app.use(express.static(distPath));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(distPath, 'index.html'));
  });
}

app.listen(PORT, () => {
  console.log(`Agri Guard API server running on http://localhost:${PORT}`);
});
