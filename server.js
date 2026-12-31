import 'dotenv/config';
import express from 'express';
import { google } from 'googleapis';

const app = express();
const PORT = process.env.PORT || 3000;
const SHEET_ID = process.env.SHEET_ID;
const INTERVAL_MS = Number(process.env.INTERVAL_MS || 60000);
const NEOPLE_BASE = 'https://api.neople.co.kr/df';
const DNFNOW_URL = 'https://dnfnow.xyz/';

const TAB_ITEMS = '품목';
const TAB_PRICES = '경매장 최저가';
const GOLD_PRICE_CELL = `${TAB_PRICES}!E2`;

let isRunning = false;
let lastRunAt = null;
let lastError = null;
let lastUpdatedCount = 0;
let lastGoldPrice = null;

function getSheetsClient() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON 환경변수가 없습니다.');
  const credentials = JSON.parse(raw);
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  return google.sheets({ version: 'v4', auth });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJsonWithRetry(url, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url);
    if (res.status === 429 || res.status >= 500) {
      if (attempt < retries) {
        await sleep(400 * (attempt + 1));
        continue;
      }
      throw new Error(`Neople API HTTP ${res.status}`);
    }
    if (!res.ok) {
      throw new Error(`Neople API HTTP ${res.status}`);
    }
    return res.json();
  }
}

async function fetchItemId(itemName, apiKey) {
  const url = `${NEOPLE_BASE}/items?itemName=${encodeURIComponent(itemName)}&wordType=match&limit=1&apikey=${encodeURIComponent(apiKey)}`;
  const data = await fetchJsonWithRetry(url);
  return data?.rows?.[0]?.itemId || null;
}

async function fetchLowestAuction(itemId, apiKey) {
  const url = `${NEOPLE_BASE}/auction?itemId=${encodeURIComponent(itemId)}&sort=unitPrice:asc&limit=1&apikey=${encodeURIComponent(apiKey)}`;
  const data = await fetchJsonWithRetry(url);
  const top = data?.rows?.[0];
  if (!top) return null;
  return { unitPrice: top.unitPrice };
}

async function fetchDnfNowGoldPrice() {
  const res = await fetch(DNFNOW_URL, {
    headers: {
      'User-Agent': 'Mozilla/5.0',
    },
  });
  if (!res.ok) throw new Error(`dnfnow HTTP ${res.status}`);

  const html = await res.text();
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ');

  const match = text.match(/골드\s*시세\s*([0-9,]+)\s*원/);
  if (!match) return null;

  return Number(match[1].replace(/,/g, ''));
}

function formatKstTime(date = new Date()) {
  return new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    year: '2-digit',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

async function runSync() {
  if (isRunning) return { skipped: true };
  isRunning = true;
  lastError = null;

  try {
    if (!SHEET_ID) throw new Error('SHEET_ID 환경변수가 없습니다.');
    const sheets = getSheetsClient();

    const batchRead = await sheets.spreadsheets.values.batchGet({
      spreadsheetId: SHEET_ID,
      ranges: [
        `${TAB_ITEMS}!B1`,
        `${TAB_ITEMS}!A5:B`,
        `${TAB_PRICES}!B1`,
        `${TAB_PRICES}!A4:C`,
      ],
    });

    const valueRanges = batchRead.data.valueRanges || [];
    const itemsKey = valueRanges[0]?.values?.[0]?.[0]?.trim() || '';
    const itemRows = valueRanges[1]?.values || [];
    const pricesKey = valueRanges[2]?.values?.[0]?.[0]?.trim() || '';
    const existingPriceRows = valueRanges[3]?.values || [];

    const apiKey =
      pricesKey ||
      itemsKey ||
      process.env.DEFAULT_NEOPLE_API_KEY ||
      '6L8xgsZNusF5kZhCJhssFB1wXuUgZIAD';

    const prevMap = new Map();
    for (let i = 1; i < existingPriceRows.length; i++) {
      const name = String(existingPriceRows[i]?.[0] || '').trim();
      if (name) prevMap.set(name, existingPriceRows[i]);
    }

    const itemIdUpdates = [];
    const priceRows = [['아이템 이름', '경매장 최저가', '갱신시간']];
    let updatedCount = 0;

    for (let i = 0; i < itemRows.length; i++) {
      const rowNum = 5 + i;
      const itemName = String(itemRows[i]?.[0] || '').trim();
      let itemId = String(itemRows[i]?.[1] || '').trim();
      if (!itemName) continue;

      if (!itemId) {
        try {
          itemId = (await fetchItemId(itemName, apiKey)) || '';
          if (itemId) {
            itemIdUpdates.push({
              range: `${TAB_ITEMS}!B${rowNum}`,
              values: [[itemId]],
            });
          }
          await sleep(120);
        } catch (e) {
          console.error(`[itemId 오류] ${itemName}:`, e.message);
        }
      }

      const prev = prevMap.get(itemName);
      if (!itemId) {
        priceRows.push([
          itemName,
          prev?.[1] ?? '검색 실패',
          prev?.[2] ?? formatKstTime(),
        ]);
        continue;
      }

      try {
        const auction = await fetchLowestAuction(itemId, apiKey);
        if (auction) {
          const prevPrice = prev?.[1];
          const changed = Number(prevPrice) !== Number(auction.unitPrice);
          priceRows.push([
            itemName,
            auction.unitPrice,
            changed || !prev?.[2] ? formatKstTime() : prev[2],
          ]);
          if (changed) updatedCount++;
        } else {
          priceRows.push([
            itemName,
            '매물 없음',
            prev?.[2] ?? formatKstTime(),
          ]);
        }
        await sleep(120);
      } catch (e) {
        console.error(`[경매장 오류] ${itemName}:`, e.message);
        priceRows.push([
          itemName,
          prev?.[1] ?? '오류',
          prev?.[2] ?? formatKstTime(),
        ]);
      }
    }

    const writeData = [
      {
        range: `${TAB_PRICES}!A4:C${Math.max(4 + priceRows.length - 1, 5)}`,
        values: priceRows,
      },
      ...itemIdUpdates,
    ];

    if (!itemsKey && apiKey) {
      writeData.push({ range: `${TAB_ITEMS}!B1`, values: [[apiKey]] });
    }
    if (!pricesKey && apiKey) {
      writeData.push({ range: `${TAB_PRICES}!B1`, values: [[apiKey]] });
    }

    try {
      const goldPrice = await fetchDnfNowGoldPrice();
      if (goldPrice !== null) {
        lastGoldPrice = goldPrice;
        writeData.push({
          range: GOLD_PRICE_CELL,
          values: [[goldPrice]],
        });
      }
    } catch (e) {
      console.error('[dnfnow 골드시세 오류]:', e.message);
    }

    await sheets.spreadsheets.values.clear({
      spreadsheetId: SHEET_ID,
      range: `${TAB_PRICES}!A4:C200`,
    });

    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: {
        valueInputOption: 'RAW',
        data: writeData,
      },
    });

    lastRunAt = formatKstTime();
    lastUpdatedCount = updatedCount;
    return {
      ok: true,
      count: priceRows.length - 1,
      updatedCount,
      goldPrice: lastGoldPrice,
    };
  } catch (err) {
    lastError = err.message;
    console.error('[sync 실패]', err);
    return { ok: false, error: err.message };
  } finally {
    isRunning = false;
  }
}

app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    isRunning,
    lastRunAt,
    lastUpdatedCount,
    lastGoldPrice,
    lastError,
  });
});

app.get('/health', (req, res) => res.status(200).send('OK'));

app.post('/sync', async (req, res) => {
  const result = await runSync();
  res.json(result);
});

app.listen(PORT, () => {
  console.log(`Server listening on :${PORT}`);
  runSync();
  setInterval(runSync, INTERVAL_MS);
});