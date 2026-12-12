#!/usr/bin/env node
// Fills `__STRING_NOT_TRANSLATED__` entries left by `pnpm i18n:extract`.
//
// 1. Glossary (optional, `--glossary <tsv>` with columns name/en/zh-CN/zh-TW): strings
//    ported from Legado / 阅读Sigma reuse the original Chinese wording. Placeholders
//    (`%s`, `%1$d`, …) are mapped onto our `{{name}}` placeholders in order.
//    Sources: https://github.com/gedoor/legado and https://github.com/Luoyacheng/legado-E
//    (app/src/main/res/values*/strings.xml, GPL-3.0).
// 2. Everything else is machine-translated from English through the public Google
//    Translate endpoint (translate.googleapis.com, client=gtx). `{{placeholders}}` are
//    protected; if a placeholder does not survive translation the English text is kept
//    and the key is reported.
//
// Usage: node scripts/i18n-fill.mjs [--glossary legado-strings.tsv] [--lang de,ja] [--dry-run]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MISSING = '__STRING_NOT_TRANSLATED__';
const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const localesDir = path.join(appDir, 'public/locales');
const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;
const PLACEHOLDER = /\{\{\s*[\w.]+\s*\}\}/g;
const LEGADO_PLACEHOLDER = /%(?:\d+\$)?[sd]/g;
const GTX_LANG = { 'pt-BR': 'pt', he: 'iw', 'zh-CN': 'zh-CN', 'zh-TW': 'zh-TW' };
const CONCURRENCY = 1;
const BATCH_CHARS = 1200;
const REQUEST_PACE_MS = 300;

const args = process.argv.slice(2);
const argValue = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const dryRun = args.includes('--dry-run');
const onlyLangs = argValue('--lang')?.split(',');

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, data) => fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);

const unescapeAndroid = (s) =>
  s
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(Number.parseInt(h, 16)))
    .replace(/\\n/g, '\n')
    .replace(/\\(['"@?])/g, '$1')
    .trim();

const normalizeForMatch = (s, re) => s.replace(re, '{}').trim().toLowerCase();

function loadGlossary(file) {
  const glossary = new Map();
  if (!file) return glossary;
  const [header, ...rows] = fs.readFileSync(file, 'utf8').split('\n');
  const cols = header.split('\t');
  const en = cols.indexOf('en');
  const zhCN = cols.indexOf('zh-CN');
  const zhTW = cols.indexOf('zh-TW');
  for (const row of rows) {
    const cells = row.split('\t');
    if (!cells[en] || !cells[zhCN]) continue;
    const key = normalizeForMatch(unescapeAndroid(cells[en]), LEGADO_PLACEHOLDER);
    if (glossary.has(key)) continue;
    glossary.set(key, {
      'zh-CN': unescapeAndroid(cells[zhCN]),
      'zh-TW': cells[zhTW] ? unescapeAndroid(cells[zhTW]) : '',
    });
  }
  return glossary;
}

// Replaces Legado placeholders, in order, with the placeholders of our English source.
function adoptPlaceholders(text, source) {
  const ours = source.match(PLACEHOLDER) ?? [];
  const theirs = text.match(LEGADO_PLACEHOLDER) ?? [];
  if (ours.length !== theirs.length) return null;
  let i = 0;
  return text.replace(LEGADO_PLACEHOLDER, () => ours[i++]);
}

const protect = (text) => {
  const tokens = text.match(PLACEHOLDER) ?? [];
  let i = 0;
  return { masked: text.replace(PLACEHOLDER, () => `[${i++}]`), tokens };
};

const unprotect = (text, tokens) => {
  const out = text.replace(/\[\s*(\d+)\s*\]/g, (m, n) => tokens[Number(n)] ?? m);
  const ok = tokens.every((t) => out.includes(t)) && (out.match(PLACEHOLDER) ?? []).length === tokens.length;
  return ok ? out : null;
};

async function gtx(text, sl, tl) {
  const url = new URL('https://translate.googleapis.com/translate_a/single');
  url.search = new URLSearchParams({ client: 'gtx', sl, tl, dt: 't' }).toString();
  const body = new URLSearchParams({ q: text }).toString();
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    await new Promise((r) => setTimeout(r, REQUEST_PACE_MS));
    if (res.ok) {
      const data = await res.json();
      return data[0].map((seg) => seg[0]).join('');
    }
    if (attempt >= 4) throw new Error(`gtx ${res.status} for ${tl}`);
    await new Promise((r) => setTimeout(r, 1500 * 2 ** attempt));
  }
}

// Translates many strings with few requests: one string per line, verified by line count.
async function translateMany(texts, sl, tl) {
  const unique = [];
  const indexByText = new Map();
  const mapped = texts.map((t) => {
    let idx = indexByText.get(t);
    if (idx === undefined) {
      idx = unique.length;
      unique.push(t);
      indexByText.set(t, idx);
    }
    return idx;
  });

  const uniqueResults = new Array(unique.length);
  const batches = [];
  let current = [];
  let size = 0;
  unique.forEach((text, index) => {
    if (text.includes('\n')) {
      batches.push([index]);
      return;
    }
    if (current.length && (current.length >= 25 || size + text.length > BATCH_CHARS)) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(index);
    size += text.length + 1;
  });
  if (current.length) batches.push(current);

  const single = async (index) => {
    uniqueResults[index] = (await gtx(unique[index], sl, tl)).trim();
  };
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const batch = batches[next++];
      if (batch.length === 1) {
        await single(batch[0]);
        continue;
      }
      const lines = (await gtx(batch.map((i) => unique[i]).join('\n'), sl, tl))
        .split('\n')
        .filter((l) => l.length > 0);
      if (lines.length === batch.length) {
        batch.forEach((i, n) => (uniqueResults[i] = lines[n].trim()));
      } else {
        for (const i of batch) await single(i);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return mapped.map((uIdx) => uniqueResults[uIdx]);
}

async function main() {
  const glossary = loadGlossary(argValue('--glossary'));
  const en = readJson(path.join(localesDir, 'en/translation.json'));
  const langs = fs
    .readdirSync(localesDir)
    .filter((l) => l !== 'en' && (!onlyLangs || onlyLangs.includes(l)));
  const kept = [];

  for (const lng of langs) {
    const file = path.join(localesDir, lng, 'translation.json');
    const data = readJson(file);
    const pending = Object.keys(data).filter((k) => data[k] === MISSING);
    if (!pending.length) continue;

    const sourceOf = (key) => en[key] ?? (PLURAL_SUFFIX.test(key) ? key.replace(PLURAL_SUFFIX, '') : key);
    const toTranslate = [];
    let fromGlossary = 0;
    for (const key of pending) {
      const source = sourceOf(key);
      const entry = glossary.get(normalizeForMatch(source, PLACEHOLDER));
      const text = entry && (lng === 'zh-CN' || lng === 'zh-TW') ? entry[lng] : '';
      const adopted = text ? adoptPlaceholders(text, source) : null;
      const simplified = entry && lng === 'zh-TW' ? adoptPlaceholders(entry['zh-CN'], source) : null;
      if (adopted) {
        data[key] = adopted;
        fromGlossary++;
      } else if (simplified) {
        toTranslate.push({ key, source, sl: 'zh-CN', text: simplified });
      } else {
        toTranslate.push({ key, source, sl: 'en', text: source });
      }
    }

    for (const sl of ['en', 'zh-CN']) {
      const items = toTranslate.filter((t) => t.sl === sl);
      if (!items.length) continue;
      const masked = items.map((t) => protect(t.text));
      const out = dryRun
        ? items.map((t) => t.text)
        : await translateMany(
            masked.map((m) => m.masked),
            sl,
            GTX_LANG[lng] ?? lng,
          );
      items.forEach((item, i) => {
        const restored = dryRun ? item.text : unprotect(out[i], masked[i].tokens);
        if (restored) data[item.key] = restored;
        else {
          data[item.key] = item.source;
          kept.push(`${lng}: ${item.key}`);
        }
      });
    }

    if (!dryRun) writeJson(file, data);
    console.log(`${lng}: ${pending.length} filled (${fromGlossary} from glossary)`);
  }

  if (kept.length) {
    console.log(`\nKept English (placeholder lost in translation) for ${kept.length} entries:`);
    for (const k of kept) console.log(`  ${k}`);
  }
}

await main();
