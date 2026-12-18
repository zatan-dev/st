import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const IMAGES_DIR = path.join(ROOT_DIR, 'images');
const MANIFEST_JSON_PATH = path.join(IMAGES_DIR, 'manifest.json');
const MANIFEST_JS_PATH = path.join(IMAGES_DIR, 'manifest.js');

const COMPANY_ID = 'no2';
const SK_API_BASE = 'https://massmail.sk.com/menu/DietRest/Diet/meal/list';

const CF_TEXT_MODEL = process.env.CLOUDFLARE_TEXT_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const CF_TEXT_FALLBACK_MODEL = '@cf/meta/llama-3.1-8b-instruct';
const CF_IMAGE_MODEL = process.env.CLOUDFLARE_IMAGE_MODEL || '@cf/black-forest-labs/flux-2-klein-4b';
const POLLINATIONS_MODEL = process.env.POLLINATIONS_MODEL || 'flux';
const OPENAI_ENDPOINT = process.env.OPENAI_IMAGE_ENDPOINT || 'https://api.openai.com/v1/images/generations';
const OPENAI_MODEL = process.env.OPENAI_IMAGE_MODEL || 'gpt-image-2.6-flare';
const OPENAI_QUALITY = process.env.OPENAI_IMAGE_QUALITY || 'low';
const PROMPT_VERSION = 3;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function getKstNow() {
  const kst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return {
    year: kst.getUTCFullYear(),
    month: kst.getUTCMonth() + 1,
    day: kst.getUTCDate()
  };
}

function getMonthRange(year, month) {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    begin: `${year}-${pad2(month)}-01`,
    end: `${year}-${pad2(month)}-${pad2(lastDay)}`
  };
}

function parseHallMeal(rawText) {
  if (!rawText) return null;

  const idongIdx = rawText.search(/\[\s*이동식\s*\]/);
  if (idongIdx === 0) return null;

  const hallText = (idongIdx >= 0 ? rawText.slice(0, idongIdx) : rawText).trim();
  if (!hallText) return null;

  const lines = hallText
    .split(/\r?\n/)
    .map(line => line.replace(/\t+/g, ' ').trim())
    .filter(Boolean);

  if (lines.length === 0) return null;

  let topKcal = '';
  const courses = [];
  let currentCourse = null;
  let inHeader = true;

  function ensureCourse(label) {
    currentCourse = { label: label || '', kcal: '', badges: [], items: [] };
    courses.push(currentCourse);
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (/^\[\s*홀식\s*\]/.test(line)) {
      const kcalMatch = line.match(/(\d+\s*kcal)/i);
      if (kcalMatch) topKcal = kcalMatch[1].replace(/\s+/g, '');
      continue;
    }

    if (/^원산지\s*:/.test(line)) {
      inHeader = false;
      continue;
    }

    const courseMatch = line.match(/^[＜<]\s*(.+?)\s*[＞>]$/);
    if (courseMatch) {
      inHeader = false;
      const courseLabel = courseMatch[1].split(/\s*[:：]\s*/)[0].trim();
      ensureCourse(courseLabel);
      continue;
    }

    if (inHeader) {
      if (line === '운영시간') continue;
      if (/(\d{1,2}:\d{2}\s*[~-]\s*\d{1,2}:\d{2}|주공장|폴리머|FCC)/i.test(line)) {
        continue;
      }
      inHeader = false;
    }

    if (!currentCourse) {
      ensureCourse('');
    }

    if (/^\d+\s*kcal$/i.test(line) && currentCourse.items.length === 0) {
      currentCourse.kcal = line.replace(/\s+/g, '');
      continue;
    }

    if (/^[♥★].*[♥★]$/.test(line)) {
      currentCourse.badges.push(line.replace(/[♥★]/g, '').trim());
      continue;
    }

    currentCourse.items.push(line);
  }

  const validCourses = courses.filter(c => c.items.length > 0);
  if (validCourses.length === 0) return null;

  return { kcal: topKcal, courses: validCourses };
}

async function fetchLunchList(year, month) {
  const { begin, end } = getMonthRange(year, month);
  const url = `${SK_API_BASE}?begin=${begin}&end=${end}&companyId=${COMPANY_ID}&_=${Date.now()}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`SK 식단 API 오류: HTTP ${res.status}`);
  const json = await res.json();

  const groups = json && json.data && json.data.dietGroupList;
  if (!Array.isArray(groups)) throw new Error('Unexpected SK JSON response');
  const lunchGroup = groups.find(g => g.groupName === '중식');
  return lunchGroup ? (lunchGroup.dietMenuList || []) : [];
}

function loadManifest() {
  if (!fs.existsSync(MANIFEST_JSON_PATH)) {
    return { promptVersion: PROMPT_VERSION, updatedAt: null, items: {}, versions: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(MANIFEST_JSON_PATH, 'utf8'));
    const items = parsed && parsed.items && typeof parsed.items === 'object' ? parsed.items : {};
    const versions = parsed && parsed.versions && typeof parsed.versions === 'object' ? parsed.versions : {};
    const validItems = {};
    const validVersions = {};
    for (const [k, relPath] of Object.entries(items)) {
      if (typeof relPath === 'string' && fs.existsSync(path.join(ROOT_DIR, relPath))) {
        validItems[k] = relPath;
        validVersions[k] = Number(versions[k]) || Number(parsed.promptVersion) || 1;
      }
    }
    return {
      promptVersion: Number(parsed.promptVersion) || 1,
      updatedAt: parsed.updatedAt || null,
      items: validItems,
      versions: validVersions
    };
  } catch {
    return { promptVersion: PROMPT_VERSION, updatedAt: null, items: {}, versions: {} };
  }
}

function saveManifest(manifest) {
  fs.mkdirSync(IMAGES_DIR, { recursive: true });
  const sortedItems = {};
  const sortedVersions = {};
  for (const k of Object.keys(manifest.items).sort()) {
    sortedItems[k] = manifest.items[k];
    if (manifest.versions && manifest.versions[k]) {
      sortedVersions[k] = manifest.versions[k];
    }
  }
  const nowIso = new Date().toISOString();
  const fullOut = {
    promptVersion: PROMPT_VERSION,
    updatedAt: nowIso,
    items: sortedItems,
    versions: sortedVersions
  };
  const webOut = {
    updatedAt: nowIso,
    items: sortedItems
  };
  fs.writeFileSync(MANIFEST_JSON_PATH, JSON.stringify(fullOut, null, 2) + '\n', 'utf8');
  fs.writeFileSync(MANIFEST_JS_PATH, `window.__SKBAB_MANIFEST__ = ${JSON.stringify(webOut)};\n`, 'utf8');
}

function detectExtFromBase64(b64) {
  if (b64.startsWith('UklGR')) return 'webp';
  if (b64.startsWith('/9j/')) return 'jpg';
  return 'png';
}

function detectExtFromContentType(ct) {
  if (!ct) return 'jpg';
  if (ct.includes('webp')) return 'webp';
  if (ct.includes('png')) return 'png';
  return 'jpg';
}

function formatDishNameForPrompt(name) {
  return String(name || '').replace(/\*/g, ' with ').replace(/\s+/g, ' ').trim();
}

function buildFallbackPrompt(task) {
  const main = formatDishNameForPrompt(task.mainDish);
  const sides = task.sideDishes.map(formatDishNameForPrompt).filter(Boolean).join(', ');
  return [
    'Overhead top-down food photograph of one complete Korean cafeteria stainless-steel rectangular 5-compartment meal tray set on a warm wooden table',
    `featuring the main dish (${main}) in the large compartment`,
    sides
      ? `combined neatly in the remaining tray compartments, soup bowl, and cup with every sub-menu (${sides})`
      : 'served in a compartmentalized meal tray',
    'natural soft daylight, realistic appetizing food photography, strictly no text, no letters, no labels, no watermark.'
  ].join(', ');
}

function cleanSecret(val) {
  return String(val || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/^Bearer\s+/i, '')
    .trim();
}

function resolveProvider() {
  const forced = (process.env.AI_PROVIDER || '').trim().toLowerCase();
  const cfAccount = cleanSecret(process.env.CLOUDFLARE_ACCOUNT_ID);
  const cfToken = cleanSecret(process.env.CLOUDFLARE_API_TOKEN);
  const pollinationsKey = cleanSecret(process.env.POLLINATIONS_API_KEY);
  const openaiKey = cleanSecret(process.env.OPENAI_API_KEY);

  if (forced === 'cloudflare' || (!forced && cfAccount && cfToken)) {
    return { name: 'cloudflare', cfAccount, cfToken };
  }
  if (forced === 'pollinations' || (!forced && pollinationsKey)) {
    return { name: 'pollinations', pollinationsKey };
  }
  if (forced === 'openai' || (!forced && openaiKey)) {
    return { name: 'openai', openaiKey };
  }
  return null;
}

/* ----- 1. Cloudflare Workers AI (무료 · 10,000 Neurons/일) ----- */
async function callCloudflareTextModel(provider, modelId, prompt) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${provider.cfAccount}/ai/run/${modelId}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${provider.cfToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messages: [
        {
          role: 'system',
          content: 'You convert Korean cafeteria lunch menus into vivid, accurate English visual prompts for an image generator. Output ONLY plain English visual description, never Korean characters, quotes, or labels.'
        },
        { role: 'user', content: prompt }
      ],
      max_tokens: 240
    })
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    console.warn(`  [번역 경고] ${modelId} HTTP ${res.status}`);
    return null;
  }
  const raw = (
    (json && json.result && typeof json.result.response === 'string' && json.result.response) ||
    (json && json.result && Array.isArray(json.result.choices) && json.result.choices[0] && json.result.choices[0].message && json.result.choices[0].message.content) ||
    ''
  );
  // 혹시라도 한글/인용부호가 섞이면 제거해 이미지 내 깨진 글자 렌더링 방지
  const cleaned = raw
    .replace(/[\u3131-\u318E\uAC00-\uD7A3]+/g, '')
    .replace(/["`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || null;
}

async function translateDishToEnglishCf(provider, task) {
  const main = formatDishNameForPrompt(task.mainDish);
  const sidesList = task.sideDishes.map(formatDishNameForPrompt).filter(Boolean);
  const prompt = [
    'Describe ONE overhead top-down photograph of a complete Korean cafeteria lunch set combining the main dish AND every single sub-menu together on one rectangular compartmentalized stainless-steel Korean meal tray (plus a separate soup bowl and drink cup/bottle beside the tray).',
    'Rules:',
    '1. Do NOT focus only on the main dish — explicitly describe the food inside EVERY compartment: main dish compartment, rice compartment, soup bowl, 3-4 small side dish/kimchi/salad compartments, and the drink/fruit.',
    '2. Translate Korean food names accurately into visual ingredients and textures.',
    '3. Write ONE concise English visual description (70-95 words). NEVER include Korean words, titles, labels, captions, or quotation marks.',
    `Main dish: ${main}`,
    sidesList.length > 0 ? `Sub-menus to combine in the same tray: ${sidesList.join(' | ')}` : ''
  ].filter(Boolean).join('\n');

  try {
    let text = await callCloudflareTextModel(provider, CF_TEXT_MODEL, prompt);
    if (!text && CF_TEXT_MODEL !== CF_TEXT_FALLBACK_MODEL) {
      text = await callCloudflareTextModel(provider, CF_TEXT_FALLBACK_MODEL, prompt);
    }
    if (text) {
      console.log(`  [조합 프롬프트] ${text.slice(0, 110)}...`);
    }
    return text
      ? `${text}, realistic overhead Korean cafeteria meal tray photography, natural soft daylight, appetizing colors, strictly no text, no letters, no labels, no watermark`
      : null;
  } catch {
    return null;
  }
}

async function generateWithCloudflare(provider, task) {
  const translatedPrompt = await translateDishToEnglishCf(provider, task);
  const prompt = translatedPrompt || buildFallbackPrompt(task);

  const url = `https://api.cloudflare.com/client/v4/accounts/${provider.cfAccount}/ai/run/${CF_IMAGE_MODEL}`;
  const isFlux2 = /flux-2/i.test(CF_IMAGE_MODEL);

  let fetchOpts;
  if (isFlux2) {
    const form = new FormData();
    form.append('prompt', prompt);
    form.append('width', '1024');
    form.append('height', '1024');
    fetchOpts = {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${provider.cfToken}`
      },
      body: form
    };
  } else {
    fetchOpts = {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${provider.cfToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ prompt, steps: 4 })
    };
  }

  const res = await fetch(url, fetchOpts);
  const contentType = (res.headers.get('content-type') || '').toLowerCase();

  if (res.ok && contentType.startsWith('image/')) {
    const ext = detectExtFromContentType(contentType);
    const arrBuf = await res.arrayBuffer();
    return { ext, buffer: Buffer.from(arrBuf) };
  }

  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.success) {
    const errMsg = (json && Array.isArray(json.errors) && json.errors[0] && json.errors[0].message)
      ? json.errors[0].message
      : `Cloudflare AI HTTP ${res.status}`;
    const err = new Error(errMsg);
    err.status = res.status;
    throw err;
  }

  const b64 = json && json.result && json.result.image;
  if (!b64) throw new Error('Cloudflare 응답에 result.image가 없습니다.');
  const ext = detectExtFromBase64(b64);
  return { ext, buffer: Buffer.from(b64, 'base64') };
}

/* ----- 2. Pollinations.ai (무료 티어 · GitHub 로그인 키 발급) ----- */
async function generateWithPollinations(provider, task) {
  const prompt = buildFallbackPrompt(task);
  const encoded = encodeURIComponent(prompt);
  const seed = Math.abs(Number(task.ymd.split('-').join('')) + task.courseIdx);
  const url = `https://gen.pollinations.ai/image/${encoded}?model=${encodeURIComponent(POLLINATIONS_MODEL)}&width=1024&height=1024&seed=${seed}&output_format=webp&safe=true`;

  const res = await fetch(url, {
    headers: {
      'Authorization': `Bearer ${provider.pollinationsKey}`
    }
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    let detail = txt;
    try {
      const errJson = JSON.parse(txt);
      detail = (errJson && errJson.error && errJson.error.message) || errJson.message || txt;
    } catch {}
    const err = new Error(`Pollinations HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 180)}` : ''}`);
    err.status = res.status;
    throw err;
  }

  const ext = detectExtFromContentType(res.headers.get('content-type'));
  const arrBuf = await res.arrayBuffer();
  return { ext, buffer: Buffer.from(arrBuf) };
}

/* ----- 3. OpenAI (선택) ----- */
async function generateWithOpenAi(provider, task) {
  const prompt = buildFallbackPrompt(task);

  async function post(payload) {
    const res = await fetch(OPENAI_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${provider.openaiKey}`
      },
      body: JSON.stringify(payload)
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = (json && json.error && json.error.message) ? json.error.message : `HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return json;
  }

  let json;
  try {
    json = await post({
      model: OPENAI_MODEL,
      prompt,
      n: 1,
      size: '1024x1024',
      quality: OPENAI_QUALITY,
      output_format: 'webp',
      output_compression: 82
    });
  } catch (err) {
    if (err.status === 400 && /output_format|output_compression|quality/i.test(err.message)) {
      json = await post({ model: OPENAI_MODEL, prompt, n: 1, size: '1024x1024' });
    } else {
      throw err;
    }
  }

  const first = json && Array.isArray(json.data) ? json.data[0] : null;
  if (!first) throw new Error('OpenAI 응답에 이미지가 없습니다.');

  if (first.b64_json) {
    const ext = detectExtFromBase64(first.b64_json);
    return { ext, buffer: Buffer.from(first.b64_json, 'base64') };
  }
  if (first.url) {
    const imgRes = await fetch(first.url);
    if (!imgRes.ok) throw new Error(`이미지 다운로드 실패: HTTP ${imgRes.status}`);
    const ext = detectExtFromContentType(imgRes.headers.get('content-type'));
    return { ext, buffer: Buffer.from(await imgRes.arrayBuffer()) };
  }
  throw new Error('지원되지 않는 이미지 응답 형식입니다.');
}

async function generateImage(provider, task) {
  const run = () => {
    if (provider.name === 'cloudflare') return generateWithCloudflare(provider, task);
    if (provider.name === 'pollinations') return generateWithPollinations(provider, task);
    return generateWithOpenAi(provider, task);
  };

  try {
    return await run();
  } catch (err) {
    if (err.status === 429 || (err.status >= 500 && err.status < 600)) {
      await new Promise(r => setTimeout(r, 3000));
      return await run();
    }
    throw err;
  }
}

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    force: process.env.FORCE_REGEN === 'true',
    month: process.env.TARGET_MONTH || '',
    limit: Infinity
  };

  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--force') opts.force = true;
    else if (arg.startsWith('--month=')) opts.month = arg.slice('--month='.length).trim();
    else if (arg.startsWith('--limit=')) {
      const n = Number(arg.slice('--limit='.length));
      if (Number.isFinite(n) && n > 0) opts.limit = n;
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const provider = resolveProvider();

  if (!opts.dryRun && !provider) {
    const msg = '무료 AI 키가 설정되지 않았습니다. (CLOUDFLARE_ACCOUNT_ID+CLOUDFLARE_API_TOKEN 또는 POLLINATIONS_API_KEY)';
    if (process.env.GITHUB_ACTIONS) console.log(`::error::${msg}`);
    console.error(`오류: ${msg}`);
    process.exit(1);
  }

  const kst = getKstNow();
  const monthsToFetch = [];

  if (opts.month) {
    const m = opts.month.match(/^(\d{4})-(\d{1,2})$/);
    if (!m) {
      console.error(`잘못된 --month 형식입니다: ${opts.month} (예: 2026-12)`);
      process.exit(1);
    }
    monthsToFetch.push({ year: Number(m[1]), month: Number(m[2]) });
  } else {
    monthsToFetch.push({ year: kst.year, month: kst.month });
    if (kst.day >= 25) {
      const nextMonth = kst.month === 12 ? 1 : kst.month + 1;
      const nextYear = kst.month === 12 ? kst.year + 1 : kst.year;
      monthsToFetch.push({ year: nextYear, month: nextMonth });
    }
  }

  const dayMap = new Map();
  for (const target of monthsToFetch) {
    console.log(`식단 조회: ${target.year}-${pad2(target.month)}`);
    const menuList = await fetchLunchList(target.year, target.month);
    for (const menu of menuList) {
      for (const diet of (menu.dietList || [])) {
        if (!diet.registedDate) continue;
        const ymd = diet.registedDate.slice(0, 10);
        const parsed = parseHallMeal(diet.mealItems);
        if (parsed) dayMap.set(ymd, parsed);
      }
    }
  }

  const manifest = loadManifest();
  const dates = Array.from(dayMap.keys()).sort();
  const tasks = [];
  let skipped = 0;

  for (const ymd of dates) {
    const parsed = dayMap.get(ymd);
    parsed.courses.forEach((course, courseIdx) => {
      const [mainDish, ...sideDishes] = course.items;
      const cacheKey = `${ymd}::${courseIdx}::${mainDish}`;
      const existingRel = manifest.items[cacheKey];
      const existingExists = existingRel && fs.existsSync(path.join(ROOT_DIR, existingRel));
      const existingVersion = (manifest.versions && manifest.versions[cacheKey]) || 1;
      const isUpToDate = existingExists && existingVersion >= PROMPT_VERSION;

      if (!opts.force && isUpToDate) {
        skipped++;
        return;
      }

      tasks.push({
        cacheKey,
        ymd,
        courseIdx,
        courseLabel: course.label,
        mainDish,
        sideDishes
      });
    });
  }

  const limitedTasks = tasks.slice(0, opts.limit);
  console.log(`공급자: ${provider ? provider.name : 'dry-run'} | 전체 코스: ${skipped + tasks.length}개 | 기존 캐시 건너뜀: ${skipped}개 | 생성 대상: ${limitedTasks.length}개`);

  if (opts.dryRun) {
    for (const t of limitedTasks) {
      console.log(`  [DRY-RUN] ${t.ymd} #${t.courseIdx} (${t.courseLabel || '단일'}) -> ${t.mainDish} + [${t.sideDishes.join(', ')}]`);
    }
    return;
  }

  if (limitedTasks.length === 0) {
    saveManifest(manifest);
    console.log('새로 생성할 메뉴 그림이 없습니다.');
    return;
  }

  fs.mkdirSync(IMAGES_DIR, { recursive: true });
  let done = 0;
  let failed = 0;
  let cursor = 0;
  let fatalError = null;
  const CONCURRENCY = 2;

  function isFatalStatus(status) {
    return status === 400 || status === 401 || status === 402 || status === 403 || status === 404;
  }

  async function worker() {
    while (cursor < limitedTasks.length && !fatalError) {
      const idx = cursor++;
      const task = limitedTasks[idx];
      try {
        console.log(`[${idx + 1}/${limitedTasks.length}] 생성 중: ${task.ymd} (${task.mainDish}${task.sideDishes.length ? ` + 서브 ${task.sideDishes.length}종` : ''})`);
        const { ext, buffer } = await generateImage(provider, task);
        const relPath = `images/${task.ymd}_${task.courseIdx}.${ext}`;
        const absPath = path.join(ROOT_DIR, relPath);
        const prevRel = manifest.items[task.cacheKey];
        if (prevRel && prevRel !== relPath) {
          const prevAbs = path.join(ROOT_DIR, prevRel);
          if (fs.existsSync(prevAbs)) fs.unlinkSync(prevAbs);
        }
        fs.writeFileSync(absPath, buffer);
        manifest.items[task.cacheKey] = relPath;
        if (!manifest.versions) manifest.versions = {};
        manifest.versions[task.cacheKey] = PROMPT_VERSION;
        saveManifest(manifest);
        done++;
      } catch (err) {
        failed++;
        console.error(`  실패 (${task.cacheKey}): ${err.message}`);
        if (!fatalError && isFatalStatus(err.status)) {
          fatalError = err;
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, limitedTasks.length) }, () => worker()));
  saveManifest(manifest);
  console.log(`완료: ${done}개 생성, ${failed}개 실패`);

  if (fatalError && done === 0) {
    if (process.env.GITHUB_ACTIONS) {
      console.log(`::error::[${provider.name}] ${fatalError.message}`);
    }
    process.exit(1);
  }
  if (failed > 0 && done === 0) {
    if (process.env.GITHUB_ACTIONS) {
      console.log(`::error::[${provider.name}] 모든 이미지 생성이 실패했습니다.`);
    }
    process.exit(1);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
