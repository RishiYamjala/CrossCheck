import { createServer } from 'node:http';
import { existsSync, createReadStream, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI } from '@google/genai';
import { createServer as createViteServer } from 'vite';
import * as campus from './src/data/mockData.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const port = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';
const maxBodyBytes = 1_000;
const windowMs = 60_000;
const perClientLimit = 10;
const globalUpstreamLimit = 20;
const cacheTtlMs = 10 * 60_000;
const clientHits = new Map();
const cache = new Map();
let upstreamHits = [];

function recent(hits, now) {
  return hits.filter((time) => now - time < windowMs);
}

function allowClient(ip, now = Date.now()) {
  for (const [key, hits] of clientHits) if (!recent(hits, now).length) clientHits.delete(key);
  const hits = recent(clientHits.get(ip) || [], now);
  if (hits.length >= perClientLimit) return false;
  clientHits.set(ip, [...hits, now]);
  return true;
}

// The browser only chooses which systems are linked. All prompt data is built here.
function selectSystems(body) {
  const ids = body?.connectedSystems;
  const known = campus.SYSTEMS.map((system) => system.id);
  if (!Array.isArray(ids) || ids.length > known.length || !ids.every((id) => known.includes(id))) return null;
  return known.filter((id) => ids.includes(id));
}

function buildData(linked) {
  const { SYSTEMS, student } = campus;
  const pick = ({ id, name }) => ({ id, name });
  return {
    student: { id: student.id, name: student.name, campus: student.campus },
    connectedSystems: SYSTEMS.filter((system) => linked.includes(system.id)).map(pick),
    availableSystems: SYSTEMS.map(pick),
    timeline: student.events.filter((event) => linked.includes(event.system)).sort((a, b) => a.time.localeCompare(b.time)),
    ruleBasedFindings: campus.detectConflicts(student, linked),
    timetable: campus.timetable,
    attendance: campus.attendanceSummary,
    maintenanceAlerts: campus.maintenanceAlerts,
    messMenu: campus.messMenu,
    classTopics: campus.classTopics,
    examMaterials: campus.examMaterials,
    campusPlaces: campus.campusPlaces,
    events: campus.srmapEvents,
    shuttleRoutes: campus.shuttleRoutes,
    clubs: campus.srmapClubs,
  };
}

const analysisSchema = {
  type: 'object',
  properties: {
    issues: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['high', 'medium', 'low'] },
          title: { type: 'string' },
          description: { type: 'string' },
          systems_involved: { type: 'array', items: { type: 'string' } },
          affected: { type: 'string' },
          evidence: { type: 'array', items: { type: 'string' } },
          recommendation: { type: 'string' },
        },
        required: ['severity', 'title', 'description', 'systems_involved', 'affected', 'evidence', 'recommendation'],
      },
    },
    summary: { type: 'string' },
    overall_status: { type: 'string' },
  },
  required: ['issues', 'summary', 'overall_status'],
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

async function readJson(req) {
  let size = 0;
  let raw = '';
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBodyBytes) throw new Error('Request data is too large.');
    raw += chunk;
  }
  if (!raw) return {};
  return JSON.parse(raw);
}

function buildPrompt(data) {
  return `You are the Cross-System Intelligence layer for CrossCheck Me, a student portal built around PS02: “When Systems Don't Understand Each Other.”

Do not behave like a generic chatbot. Analyze the connected systems together and find relationships, conflicts, risks, fragmented-information problems, affected people/resources, evidence, and practical actions. Only use the supplied data. Do not invent policies, room availability, student counts, or facts not supported by evidence. If the data is insufficient for a claim, say so clearly.

Return ONLY valid JSON matching the requested schema. Use severity values high, medium, or low. Prefer a small number of useful issues over a long list. If no meaningful issue is supported, return an empty issues array and explain why in summary.

The required reasoning chain is: fragmented systems -> cross-system data -> Gemini analysis -> hidden connection/conflict -> impact -> recommended action.

CURRENT CROSSCHECK ME DATA:
${JSON.stringify(data, null, 2)}`;
}

function isRetryableGeminiError(error) {
  const message = String(error?.message || error);
  return error?.status === 429 || error?.status === 503 || message.includes('"code":429') || message.includes('"code":503') || message.includes('high demand');
}

async function generateWithRetry(ai, model, prompt) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await ai.models.generateContent({
        model,
        contents: prompt,
        config: {
          temperature: 0.2,
          responseMimeType: 'application/json',
          responseJsonSchema: analysisSchema,
        },
      });
    } catch (error) {
      lastError = error;
      if (!isRetryableGeminiError(error) || attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 700 * (attempt + 1)));
    }
  }
  throw lastError;
}

async function requestAnalysis(linked) {
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const response = await generateWithRetry(ai, process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite', buildPrompt(buildData(linked)));
  const text = response.text?.trim();
  if (!text) throw new Error('Gemini returned an empty response.');
  return JSON.parse(text);
}

async function handleAnalysis(req, res) {
  if (!allowClient(req.socket.remoteAddress || 'unknown')) {
    res.setHeader('retry-after', '60');
    return sendJson(res, 429, { error: 'Too many requests. Try again in a minute.' });
  }
  if (!process.env.GEMINI_API_KEY) {
    sendJson(res, 503, { error: 'AI analysis unavailable: GEMINI_API_KEY is not configured on the server.' });
    return;
  }
  let body;
  try {
    body = await readJson(req);
  } catch {
    return sendJson(res, 400, { error: 'Invalid request.' });
  }
  const linked = selectSystems(body);
  if (!linked) return sendJson(res, 400, { error: 'Invalid request.' });

  const key = linked.join(',');
  const now = Date.now();
  let entry = cache.get(key);
  if (!entry || entry.expires <= now) {
    upstreamHits = recent(upstreamHits, now);
    if (upstreamHits.length >= globalUpstreamLimit) {
      res.setHeader('retry-after', '60');
      return sendJson(res, 429, { error: 'AI analysis is busy. Try again in a minute.' });
    }
    upstreamHits.push(now);
    // Cache the promise so simultaneous identical requests share one Gemini call.
    entry = { expires: now + cacheTtlMs, result: requestAnalysis(linked) };
    cache.set(key, entry);
  }
  try {
    sendJson(res, 200, await entry.result);
  } catch (error) {
    if (cache.get(key) === entry) cache.delete(key);
    console.error('Gemini cross-system analysis failed:', error?.message || error);
    sendJson(res, 502, { error: 'AI analysis unavailable right now. Please try again.' });
  }
}

function mimeType(path) {
  return ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.json': 'application/json; charset=utf-8' })[extname(path).toLowerCase()] || 'application/octet-stream';
}

async function serveProduction(req, res, pathname) {
  if (pathname === '/_app/health') return sendJson(res, 200, { ok: true });
  const dist = join(root, 'dist');
  const requested = normalize(join(dist, pathname === '/' ? 'index.html' : pathname));
  const safePath = requested.startsWith(dist) ? requested : join(dist, 'index.html');
  const file = existsSync(safePath) && statSync(safePath).isFile() ? safePath : join(dist, 'index.html');
  res.writeHead(200, { 'content-type': mimeType(file), 'cache-control': file.endsWith('index.html') ? 'no-cache' : 'public, max-age=31536000, immutable' });
  createReadStream(file).pipe(res);
}

async function main() {
  const vite = isProduction ? null : await createViteServer({ root, server: { middlewareMode: true }, appType: 'spa' });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'POST' && url.pathname === '/api/cross-system-analysis') return handleAnalysis(req, res);
    if (req.method === 'GET' && url.pathname === '/_app/health') return sendJson(res, 200, { ok: true });
    if (vite) return vite.middlewares(req, res, () => { if (!res.headersSent) sendJson(res, 404, { error: 'Not found' }); });
    if (req.method === 'GET') return serveProduction(req, res, url.pathname);
    sendJson(res, 405, { error: 'Method not allowed' });
  });
  server.listen(port, '0.0.0.0', () => console.log(`CrossCheck server listening on http://0.0.0.0:${port}`));
}

main().catch((error) => { console.error(error); process.exit(1); });
