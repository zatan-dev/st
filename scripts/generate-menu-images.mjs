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

const CF_TEXT_MODEL = process.env.CLOUDFLARE_TEXT_MODEL || '@cf/meta/llama-3.1-8b-instruct';
const CF_IMAGE_MODEL = process.env.CLOUDFLARE_IMAGE_MODEL || '@cf/black-forest-labs/flux-1-schnell';
const POLLINATIONS_MODEL = process.env.POLLINATIONS_MODEL || 'flux';
const OPENAI_ENDPOINT = process.env.OPENAI_IMAGE_ENDPOINT || 'https://api.openai.com/v1/images/generations';
const OPENAI_MODEL = process.env.OPENAI_IMAGE_MODEL || 'gpt-image-2.6-flare';
const OPENAI_QUALITY = process.env.OPENAI_IMAGE_QUALITY || 'low';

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
    return { updatedAt: null, items: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(MANIFEST_JSON_PATH, 'utf8'));
    const items = parsed && parsed.items && typeof parsed.items === 'object' ? parsed.items : {};
    const validItems = {};
    for (const [k, relPath] of Object.entries(items)) {
      if (typeof relPath === 'string' && fs.existsSync(path.join(ROOT_DIR, relPath))) {
        validItems[k] = relPath;
      }
    }
    return { updatedAt: parsed.updatedAt || null, items: validItems };
  } catch {
    return { updatedAt: null, items: {} };
  }
}

function saveManifest(manifest) {
  fs.mkdirSync(IMAGES_DIR, { recursive: true });
  const sortedItems = {};
  for (const k of Object.keys(manifest.items).sort()) {
    sortedItems[k] = manifest.items[k];
  }
  const out = {
    updatedAt: new Date().toISOString(),
    items: sortedItems
  };
  fs.writeFileSync(MANIFEST_JSON_PATH, JSON.stringify(out, null, 2) + '\n', 'utf8');
  fs.writeFileSync(MANIFEST_JS_PATH, `window.__SKBAB_MANIFEST__ = ${JSON.stringify(out)};\n`, 'utf8');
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

function buildFallbackPrompt(task) {
  const sides = task.sideDishes.slice(0, 4).join(', ');
  const courseHint = task.courseLabel ? ` (${task.courseLabel})` : '';
  return [
    `Appetizing top-down food illustration of Korean cafeteria lunch dish "${task.mainDish}"${courseHint}`,
    sides ? `served neatly on a clean meal tray with side dishes (${sides})` : 'served neatly on a clean meal tray',
    'warm pastel studio lighting, vibrant appetizing colors, cozy editorial food illustration style, no text, no letters, no watermark.'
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
async function translateDishToEnglishCf(provider, task) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${provider.cfAccount}/ai/run/${CF_TEXT_MODEL}`;
  const sides = task.sideDishes.slice(0, 4).join(', ');
  const prompt = [
    'Describe this Korean cafeteria lunch in one concise English visual sentence for an image generator.',
    'Translate Korean dish names accurately into visual food ingredients and plating (e.g. pork cutlet, spicy pork stir-fry, kimchi, soup).',
    'Reply ONLY with the English visual prompt, under 45 words, no quotes.',
    `Main dish: ${task.mainDish}`,
    sides ? `Side dishes: ${sides}` : ''
  ].filter(Boolean).join('\n');

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${provider.cfToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ prompt })
    });
    if (!res.ok) return null;
    const json = await res.json();
    const text = json && json.result && typeof json.result.response === 'string'
      ? json.result.response.trim()
      : '';
    return text ? `${text}, warm pastel food illustration, overhead tray view, no text, no watermark` : null;
  } catch {
    return null;
  }
}

async function generateWithCloudflare(provider, task) {
  const translatedPrompt = await translateDishToEnglishCf(provider, task);
  const prompt = translatedPrompt || buildFallbackPrompt(task);

  const url = `https://api.cloudflare.com/client/v4/accounts/${provider.cfAccount}/ai/run/${CF_IMAGE_MODEL}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${provider.cfToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ prompt, steps: 4 })
  });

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

      if (!opts.force && existingExists) {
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
      console.log(`  [DRY-RUN] ${t.ymd} #${t.courseIdx} (${t.courseLabel || '단일'}) -> ${t.mainDish}`);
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
        console.log(`[${idx + 1}/${limitedTasks.length}] 생성 중: ${task.ymd} (${task.mainDish})`);
        const { ext, buffer } = await generateImage(provider, task);
        const relPath = `images/${task.ymd}_${task.courseIdx}.${ext}`;
        const absPath = path.join(ROOT_DIR, relPath);
        fs.writeFileSync(absPath, buffer);
        manifest.items[task.cacheKey] = relPath;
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
