#!/usr/bin/env node
/**
 * footy-credit.mjs — Friday & Monday 5-a-side credit workflow
 *
 * Usage:
 *   node footy-credit.mjs <fri|mon> <command> [args...]
 *
 * Commands:
 *   refresh-token                  Refresh OAuth token (run first)
 *   update-page                    Build docs/index.html (fri + mon) + git push
 *   get-players                    List player names + rows from spreadsheet col A
 *   search-emails                  Search recent group emails
 *   get-thread <threadId>          Fetch full email thread
 *   read-headers                   Find column positions for sessions
 *   copy-columns                   Copy template columns for next week (auto-clears stale Played/Collected)
 *   clear-week                     Clear Played + Collected for current week's column (rows 10-42)
 *   write-played <row:val,...>     Write played values (e.g. "10:1,14:1,39:2")
 *   hide-old                       Hide the oldest visible session
 *   read-sessions                  Read back 2 most recent sessions for email
 *   build-email                    Build HTML email table from session data
 *   send-preview                   Send preview email to thejgs@gmail.com
 *   send-email                     Send credit email to the group
 *   pick [--cutoff "YYYY-MM-DD HH:MM"] [--thread <id>] [--no-save] [--verbose]
 *                                  (mon) Rank this week's sign-ups by the trial selection rule; prints only
 *   pick-report                    (mon) Compare the rule's picks with who actually played
 *   run-all <row:val,...>          Run copy-columns → write-played → hide-old → read-sessions → build-email → send-preview → send-email
 */

// ─── Config ────────────────────────────────────────────────────────────────────

import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';

const CRED_PATH = process.env.FOOTY_CREDIT_CREDENTIALS
  ?? path.join(os.homedir(), '.config', 'footy-credit', 'credentials.json');

function loadCredentials() {
  try {
    return JSON.parse(fs.readFileSync(CRED_PATH, 'utf8'));
  } catch (e) {
    throw new Error(
      `Cannot read credentials at ${CRED_PATH}: ${e.message}\n` +
      `Create it with refresh_token, client_id, client_secret (chmod 600).`
    );
  }
}

const CONFIG = {
  fri: {
    spreadsheetId: '1maWZi_HTOjyTbeeM3uQ2ovkFlQTCUpIcLHkvTODUAXc',
    groupEmail: 'kkfrifooty@googlegroups.com',
    emailSubject: 'fri credit',
    title: 'Fri Credit',
    searchQuery: 'to:kkfrifooty@googlegroups.com newer_than:7d',
  },
  mon: {
    spreadsheetId: '11pKmY3UITJ1faNxO_Hdb9XpVGXx63pfhjuEOc4pyw4s',
    groupEmail: 'symbionicsfooty@googlegroups.com',
    emailSubject: 'mon credit',
    title: 'Mon Credit',
    searchQuery: 'to:symbionicsfooty@googlegroups.com newer_than:7d',
  },
  credentials: loadCredentials(),
  previewEmail: 'thejgs@gmail.com',
};

// ─── State (persisted in /tmp between commands if needed) ──────────────────────

const STATE_FILE = '/tmp/footy-credit-state.json';

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
function saveState(s) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

function colIdx2Letter(idx) {
  let s = ''; idx++;
  while (idx > 0) {
    s = String.fromCharCode(64 + (idx % 26 || 26)) + s;
    idx = Math.floor((idx - (idx % 26 || 26)) / 26);
  }
  return s;
}

async function gFetch(url, opts = {}) {
  const state = loadState();
  if (!state.access_token) throw new Error('No access token. Run refresh-token first.');
  const headers = { Authorization: `Bearer ${state.access_token}`, ...opts.headers };
  const resp = await fetch(url, { ...opts, headers });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`HTTP ${resp.status}: ${text}`);
  }
  return resp.json();
}

function base64Encode(str) {
  return Buffer.from(str, 'utf8').toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64Url(str) {
  if (!str) return '';
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(padded, 'base64').toString('utf8');
}

function getBody(part) {
  let text = '';
  if (part.mimeType === 'text/plain' && part.body?.data) text += decodeBase64Url(part.body.data);
  if (part.parts) part.parts.forEach(p => { text += getBody(p); });
  return text;
}

// ─── Commands ──────────────────────────────────────────────────────────────────

// One-time interactive flow to mint a brand-new refresh_token via the browser.
// Needed when Google revokes/expires the stored refresh_token (e.g. the 7-day
// expiry that applies while the OAuth app is in "Testing" publishing status).
// Run it yourself so the browser opens on your machine: `! node footy-credit.mjs authorize`
async function authorize() {
  const { client_id, client_secret } = CONFIG.credentials;
  const port = Number(process.env.FOOTY_CREDIT_OAUTH_PORT) || 53682;
  const redirectUri = `http://localhost:${port}/`;
  const scopes = [
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/gmail.send',
    'https://www.googleapis.com/auth/gmail.readonly',
  ];
  const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    access_type: 'offline',
    prompt: 'consent', // force Google to return a fresh refresh_token
  });

  const code = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, redirectUri);
      const c = url.searchParams.get('code');
      const err = url.searchParams.get('error');
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<h2>${c ? 'Authorized — return to the terminal, you can close this tab.' : 'Authorization failed: ' + (err || 'no code')}</h2>`);
      server.close();
      c ? resolve(c) : reject(new Error(err || 'No authorization code received'));
    });
    server.listen(port, () => {
      console.log('\nOpen this URL in your browser, sign in, and approve access:\n');
      console.log(authUrl + '\n');
      console.log(`Waiting for the redirect to ${redirectUri} ...`);
      console.log('(If you get "redirect_uri_mismatch", add this redirect URI to the OAuth client in Google Cloud Console.)');
    });
  });

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, client_id, client_secret, redirect_uri: redirectUri, grant_type: 'authorization_code',
    }),
  });
  const data = await resp.json();
  if (!data.refresh_token) throw new Error('No refresh_token returned: ' + JSON.stringify(data));

  const creds = JSON.parse(fs.readFileSync(CRED_PATH, 'utf8'));
  creds.refresh_token = data.refresh_token;
  fs.writeFileSync(CRED_PATH, JSON.stringify(creds, null, 2));
  fs.chmodSync(CRED_PATH, 0o600);

  const state = loadState();
  state.access_token = data.access_token;
  saveState(state);

  console.log(`\nNew refresh_token saved to ${CRED_PATH}`);
  console.log('Access token cached — you can run the workflow now.');
}

async function refreshToken() {
  const { refresh_token, client_id, client_secret } = CONFIG.credentials;
  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ refresh_token, client_id, client_secret, grant_type: 'refresh_token' }),
  });
  const data = await resp.json();
  if (!data.access_token) throw new Error('Token refresh failed: ' + JSON.stringify(data));
  const state = loadState();
  state.access_token = data.access_token;
  saveState(state);
  console.log('Token refreshed OK');
}

async function getPlayers(mode) {
  const { spreadsheetId } = CONFIG[mode];
  const data = await gFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Credit!A10:A42`
  );
  const players = (data.values || []).map((row, i) => ({
    row: i + 10,
    name: row[0] || '',
  })).filter(p => p.name.trim() && p.name.trim() !== 'Slush Fund');
  console.log(JSON.stringify(players, null, 2));
  return players;
}

async function searchEmails(mode) {
  const { searchQuery } = CONFIG[mode];
  const q = encodeURIComponent(searchQuery);
  const data = await gFetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${q}&maxResults=20`
  );
  const ids = (data.messages || []).map(m => m.id);

  // Fetch metadata for each
  const results = [];
  for (const id of ids.slice(0, 20)) {
    const msg = await gFetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`
    );
    const hdr = (name) => msg.payload?.headers?.find(h => h.name === name)?.value || '';
    results.push({ id, threadId: msg.threadId, subject: hdr('Subject'), from: hdr('From'), date: hdr('Date'), snippet: msg.snippet });
  }
  console.log(JSON.stringify(results, null, 2));
  return results;
}

async function getThread(threadId) {
  const data = await gFetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/threads/${threadId}?format=full`
  );
  const messages = (data.messages || []).map(msg => ({
    from: msg.payload?.headers?.find(h => h.name === 'From')?.value || '',
    date: msg.payload?.headers?.find(h => h.name === 'Date')?.value || '',
    body: getBody(msg.payload).slice(0, 800),
  }));
  console.log(JSON.stringify(messages, null, 2));
  return messages;
}

async function readHeaders(mode) {
  const { spreadsheetId } = CONFIG[mode];
  const data = await gFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets(properties,data(columnMetadata(hiddenByUser),rowData(values(formattedValue))))&ranges=Credit!7:9&includeGridData=true`
  );
  const sheetData = data.sheets?.[0]?.data?.[0];
  const rows = sheetData?.rowData || [];
  const colMeta = sheetData?.columnMetadata || [];
  const numericSheetId = data.sheets?.[0]?.properties?.sheetId;

  const colMap = [];
  rows.forEach((row, rowIdx) => {
    (row.values || []).forEach((cell, colIdx) => {
      if (cell.formattedValue) colMap.push({
        row: rowIdx + 7, col: colIdx, value: cell.formattedValue,
        hidden: colMeta[colIdx]?.hiddenByUser || false,
      });
    });
  });

  const r8map = {};
  colMap.filter(c => c.row === 8).forEach(c => r8map[c.col] = c.value || '');

  const filledDates = colMap
    .filter(c => c.row === 7 && !c.hidden && /^\d+ \w+ \d+/.test(c.value))
    .filter(c => { const cnt = r8map[c.col]?.trim() || ''; return cnt && !cnt.startsWith('-'); })
    .sort((a, b) => b.col - a.col);

  const result = {
    numericSheetId,
    sess2Col: filledDates[0]?.col,
    sess2Date: filledDates[0]?.value || '',
    sess1Col: filledDates[1]?.col,
    sess1Date: filledDates[1]?.value || '',
  };

  // Save to state for subsequent commands
  const state = loadState();
  state[mode] = { ...state[mode], ...result };
  saveState(state);

  console.log(JSON.stringify(result, null, 2));
  return result;
}

async function copyColumns(mode) {
  const { spreadsheetId } = CONFIG[mode];
  const state = loadState();
  const { numericSheetId, sess2Col } = state[mode] || {};
  if (sess2Col === undefined) throw new Error('Run read-headers first');

  const data = await gFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: [{
          copyPaste: {
            source: { sheetId: numericSheetId, startRowIndex: 0, endRowIndex: 256, startColumnIndex: sess2Col, endColumnIndex: sess2Col + 3 },
            destination: { sheetId: numericSheetId, startRowIndex: 0, endRowIndex: 256, startColumnIndex: sess2Col + 3, endColumnIndex: sess2Col + 6 },
            pasteType: 'PASTE_NORMAL', pasteOrientation: 'NORMAL',
          },
        }],
      }),
    }
  );
  console.log('Columns copied OK (template for next week)');

  // PASTE_NORMAL also copies values, so the new week starts with last week's
  // Played + Collected. Refresh state pointers and clear stale data so the
  // new column is ready for write-played. Credit column has a formula —
  // leave it; it'll recompute from the now-blank Played/Collected.
  await readHeaders(mode);
  await clearWeek(mode);
}

async function clearWeek(mode) {
  const { spreadsheetId } = CONFIG[mode];
  const state = loadState();
  const { sess2Col } = state[mode] || {};
  if (sess2Col === undefined) throw new Error('Run read-headers first');

  // Slush Fund row holds a formula in Played + Collected — must not be cleared.
  // Find it dynamically so the script is resilient to row reordering.
  const namesResp = await gFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Credit!A10:A42`
  );
  const slushIdx = (namesResp.values || []).findIndex(r => /slush fund/i.test(r[0] || ''));
  const slushRow = slushIdx >= 0 ? slushIdx + 10 : null;

  // Build row ranges 10..42, splitting around Slush Fund row if present.
  const rowRanges = slushRow
    ? [[10, slushRow - 1], [slushRow + 1, 42]].filter(([a, b]) => a <= b)
    : [[10, 42]];

  const playedCol = colIdx2Letter(sess2Col);
  const collectedCol = colIdx2Letter(sess2Col + 1);
  const ranges = [];
  for (const [a, b] of rowRanges) {
    ranges.push(`Credit!${playedCol}${a}:${playedCol}${b}`);
    ranges.push(`Credit!${collectedCol}${a}:${collectedCol}${b}`);
  }

  await gFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchClear`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ranges }),
    }
  );
  console.log(
    `Cleared Played(${playedCol}) + Collected(${collectedCol}) rows 10-42` +
    (slushRow ? ` (skipped Slush Fund row ${slushRow})` : '')
  );
}

async function writePlayed(mode, rowVals) {
  const { spreadsheetId } = CONFIG[mode];
  const state = loadState();
  const { sess2Col } = state[mode] || {};
  if (sess2Col === undefined) throw new Error('Run read-headers first');

  const colLetter = colIdx2Letter(sess2Col);
  const updates = rowVals.map(rv => {
    const [row, val] = rv.split(':');
    return { range: `Credit!${colLetter}${row}`, values: [[Number(val)]] };
  });

  const data = await gFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchUpdate`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data: updates }),
    }
  );
  console.log(`Wrote ${updates.length} played values to column ${colLetter}`);
}

async function hideOld(mode) {
  const { spreadsheetId } = CONFIG[mode];
  const state = loadState();
  const { numericSheetId, sess1Col } = state[mode] || {};
  if (sess1Col === undefined) throw new Error('Run read-headers first');

  // Hide the session before sess1 (3 columns earlier)
  const oldCol = sess1Col - 3;
  if (oldCol < 1) { console.log('No older session to hide'); return; }

  await gFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: [{
          updateDimensionProperties: {
            range: { sheetId: numericSheetId, dimension: 'COLUMNS', startIndex: oldCol, endIndex: oldCol + 3 },
            properties: { hiddenByUser: true }, fields: 'hiddenByUser',
          },
        }],
      }),
    }
  );
  console.log(`Hidden columns ${oldCol}-${oldCol + 2}`);
}

async function readSessions(mode) {
  const { spreadsheetId } = CONFIG[mode];
  const state = loadState();
  const { sess1Col, sess2Col, sess1Date, sess2Date } = state[mode] || {};
  if (sess2Col === undefined) throw new Error('Run read-headers first');

  const ranges = [
    'Credit!A7:A42',
    `Credit!${colIdx2Letter(sess1Col)}7:${colIdx2Letter(sess1Col + 2)}42`,
    `Credit!${colIdx2Letter(sess2Col)}7:${colIdx2Letter(sess2Col + 2)}42`,
  ].map(r => 'ranges=' + encodeURIComponent(r)).join('&');

  const { valueRanges } = await gFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchGet?${ranges}&valueRenderOption=UNFORMATTED_VALUE`
  );
  const [colA, s1, s2] = valueRanges;

  const sess = {
    date1: sess1Date,
    date2: sess2Date,
    count1: String(s1.values?.[1]?.[0] || '').trim(),
    count2: String(s2.values?.[1]?.[0] || '').trim(),
    price1: s1.values?.[1]?.[2],
    price2: s2.values?.[1]?.[2],
    rows: (colA.values || []).slice(3).map((nameCell, i) => ({
      name: String(nameCell[0] || ''),
      s1: s1.values?.[i + 3] || [],
      s2: s2.values?.[i + 3] || [],
    })),
  };

  // Order output alphabetically by first name. Non-player rows (blank cells,
  // Slush Fund) are skipped by the renderers regardless, so push them to the end.
  const firstName = (r) =>
    String(r.name || '')
      .replace(/\s*\([^)]*\)\s*$/, '')
      .trim()
      .split(/\s+/)[0]
      .toLowerCase();
  const isPlayer = (r) => {
    const n = String(r.name || '').trim();
    return n && n !== 'Slush Fund';
  };
  sess.rows.sort((a, b) => {
    const pa = isPlayer(a), pb = isPlayer(b);
    if (pa !== pb) return pa ? -1 : 1;
    return firstName(a).localeCompare(firstName(b));
  });

  // Save for build-email
  state[mode] = { ...state[mode], sess };
  saveState(state);

  console.log(`Sessions: "${sess.date1}" (${sess.count1} players) / "${sess.date2}" (${sess.count2} players), ${sess.rows.length} player rows`);
  return sess;
}

function buildEmail(mode) {
  const state = loadState();
  const s = state[mode]?.sess;
  if (!s) throw new Error('Run read-sessions first');

  const { title } = CONFIG[mode];
  const html = buildEmailTable(s, title);

  state[mode] = { ...state[mode], emailHtml: html };
  saveState(state);

  console.log(`Email HTML built: ${html.length} chars`);
  return html;
}

async function sendPreview(mode) {
  const state = loadState();
  const html = state[mode]?.emailHtml;
  if (!html) throw new Error('Run build-email first');

  const { emailSubject } = CONFIG[mode];
  const raw = [
    `To: ${CONFIG.previewEmail}`,
    `Subject: ${emailSubject} PREVIEW`,
    'Content-Type: text/html; charset=UTF-8',
    '',
    html,
  ].join('\r\n');

  const result = await gFetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw: base64Encode(raw) }),
  });
  console.log(`Preview sent to ${CONFIG.previewEmail} — Message ID: ${result.id}`);
}

async function sendEmail(mode) {
  const state = loadState();
  const html = state[mode]?.emailHtml;
  if (!html) throw new Error('Run build-email first');

  const { groupEmail, emailSubject } = CONFIG[mode];
  const raw = [
    `To: ${groupEmail}`,
    `Subject: ${emailSubject}`,
    'Content-Type: text/html; charset=UTF-8',
    '',
    html,
  ].join('\r\n');

  const result = await gFetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw: base64Encode(raw) }),
  });
  console.log(`Sent to ${groupEmail} — Message ID: ${result.id}`);
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function fmtMoney(v) {
  if (v === '' || v === undefined || v === null) return null;
  const n = parseFloat(v);
  if (isNaN(n)) return null;
  return { n, txt: `£${n.toFixed(2)}` };
}

function buildPageTable(sess) {
  let rows = '';
  for (const r of sess.rows) {
    const name = String(r.name || '').trim();
    if (!name || name === 'Slush Fund') continue;
    const display = esc(name.replace(/\s*\([^)]*\)\s*$/, '').trim());

    const s1 = r.s1, s2 = r.s2;
    const plCell = (pl, extraClass = '') => {
      const txt = (pl === 1 || pl === '1') ? '1' : (pl > 1 ? String(pl) : '');
      const cls = (pl >= 1 ? 'pl played' : 'pl') + (extraClass ? ' ' + extraClass : '');
      return `<td class="${cls}">${txt}</td>`;
    };
    const collCell = (v) => {
      const m = fmtMoney(v);
      return `<td class="num mobile-hide">${m && m.n !== 0 ? m.txt : ''}</td>`;
    };
    const crCell = (v) => {
      const m = fmtMoney(v);
      if (!m) return `<td class="num"></td>`;
      return `<td class="num ${m.n < 0 ? 'neg' : 'pos'}">${m.txt}</td>`;
    };

    // Tag session-1 cells with mobile-hide-s1 so phones only show latest session.
    rows +=
      `<tr>` +
      `<td class="player">${display}</td>` +
      `<td class="${(s1[0] >= 1 ? 'pl played' : 'pl')} mobile-hide-s1">${(s1[0] === 1 || s1[0] === '1') ? '1' : (s1[0] > 1 ? String(s1[0]) : '')}</td>` +
      `<td class="num mobile-hide">${(() => { const m = fmtMoney(s1[1]); return m && m.n !== 0 ? m.txt : ''; })()}</td>` +
      (() => { const m = fmtMoney(s1[2]); if (!m) return `<td class="num mobile-hide-s1"></td>`; return `<td class="num mobile-hide-s1 ${m.n < 0 ? 'neg' : 'pos'}">${m.txt}</td>`; })() +
      plCell(s2[0], 'sep') + collCell(s2[1]) + crCell(s2[2]) +
      `</tr>`;
  }

  return `<table class="credit-table">
  <thead>
    <tr class="session-row">
      <th></th>
      <th colspan="3" class="mobile-hide-s1">${esc(sess.date1)}<span class="count">${esc(sess.count1 || '')} players</span></th>
      <th colspan="3" class="sep">${esc(sess.date2)}<span class="count">${esc(sess.count2 || '')} players</span></th>
    </tr>
    <tr class="col-row">
      <th class="player-h">Player</th>
      <th class="pl-h mobile-hide-s1">Pl</th><th class="mobile-hide">Collected</th><th class="mobile-hide-s1">Credit</th>
      <th class="pl-h sep">Pl</th><th class="mobile-hide">Collected</th><th>Credit</th>
    </tr>
  </thead>
  <tbody>${rows}</tbody>
</table>`;
}

// Inline-styled table for email clients (most strip <link>/<style>).
// Colours match the dark theme used on the public pages.
function buildEmailTable(sess, title) {
  const C = {
    bg: '#1a1d22',
    surface: '#252830',
    surfaceRaised: '#2d3038',
    line: '#2d3038',
    lineSoft: '#25282f',
    ink: '#e8e6e0',
    inkSoft: '#a8a59c',
    inkFaint: '#6e6c63',
    pos: '#a3c89a',
    neg: '#e0a78c',
    playedBg: '#1f3a2c',
    accent: '#d4a866',
    sans: "'Helvetica Neue', Arial, sans-serif",
  };

  const sepBorder = `border-left:1px solid ${C.line};`;
  const sessionThBase = `background:${C.surfaceRaised};color:${C.ink};font-weight:600;font-size:13px;padding:8px 6px;border-bottom:1px solid ${C.line};text-align:center;font-family:${C.sans};`;
  const sessionTh = `style="${sessionThBase}"`;
  const sessionThSep = `style="${sessionThBase}${sepBorder}"`;
  const countSpan = `style="display:block;font-size:10px;font-weight:500;color:${C.inkSoft};margin-top:2px;letter-spacing:0.06em;text-transform:uppercase;font-family:${C.sans};"`;
  const colThBase = `background:${C.surfaceRaised};color:${C.inkFaint};font-weight:600;font-size:10px;text-transform:uppercase;letter-spacing:0.06em;padding:6px 6px;border-bottom:1px solid ${C.line};font-family:${C.sans};`;
  const colTh = `style="${colThBase}text-align:right;"`;
  const colThPlayer = `style="${colThBase}text-align:left;"`;
  const colThPl = `style="${colThBase}text-align:center;"`;
  const colThPlSep = `style="${colThBase}text-align:center;${sepBorder}"`;

  const tdBase = `padding:6px 6px;border-bottom:1px solid ${C.lineSoft};font-family:${C.sans};font-size:13px;`;
  const tdPlayer = `${tdBase}color:${C.ink};font-weight:500;text-align:left;`;
  const tdPlBase = `${tdBase}text-align:center;color:${C.ink};`;
  const tdPlPlayed = `${tdBase}text-align:center;color:${C.pos};font-weight:600;background:${C.playedBg};`;
  const tdNum = `${tdBase}color:${C.inkSoft};text-align:right;`;
  const tdNumPos = `${tdBase}color:${C.pos};text-align:right;`;
  const tdNumNeg = `${tdBase}color:${C.neg};text-align:right;`;

  let rows = '';
  for (const r of sess.rows) {
    const name = String(r.name || '').trim();
    if (!name || name === 'Slush Fund') continue;
    const display = esc(name.replace(/\s*\([^)]*\)\s*$/, '').trim());

    const plCell = (pl, sep = false) => {
      const txt = (pl === 1 || pl === '1') ? '1' : (pl > 1 ? String(pl) : '');
      const style = (pl >= 1 ? tdPlPlayed : tdPlBase) + (sep ? sepBorder : '');
      return `<td style="${style}">${txt}</td>`;
    };
    const collCell = (v) => {
      const m = fmtMoney(v);
      const txt = m && m.n !== 0 ? m.txt : '';
      return `<td style="${tdNum}">${txt}</td>`;
    };
    const crCell = (v) => {
      const m = fmtMoney(v);
      if (!m) return `<td style="${tdNum}"></td>`;
      const style = m.n < 0 ? tdNumNeg : tdNumPos;
      return `<td style="${style}">${m.txt}</td>`;
    };

    rows +=
      `<tr>` +
      `<td style="${tdPlayer}">${display}</td>` +
      plCell(r.s1[0]) + collCell(r.s1[1]) + crCell(r.s1[2]) +
      plCell(r.s2[0], true) + collCell(r.s2[1]) + crCell(r.s2[2]) +
      `</tr>`;
  }

  const titleBar = `<div style="background:${C.bg};color:${C.ink};font-family:${C.sans};padding:18px 16px 8px;">` +
    `<div style="font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:${C.accent};font-weight:600;margin-bottom:4px;">Footy Credit</div>` +
    `<div style="font-size:22px;font-weight:600;letter-spacing:-0.01em;">${esc(title)}</div>` +
    `</div>`;

  const table =
    `<table cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;width:100%;background:${C.surface};">` +
    `<thead>` +
      `<tr>` +
        `<th ${sessionTh}></th>` +
        `<th colspan="3" ${sessionTh}>${esc(sess.date1)}<span ${countSpan}>${esc(sess.count1 || '')} players${fmtMoney(sess.price1) ? ` · ${fmtMoney(sess.price1).txt} each` : ''}</span></th>` +
        `<th colspan="3" ${sessionThSep}>${esc(sess.date2)}<span ${countSpan}>${esc(sess.count2 || '')} players${fmtMoney(sess.price2) ? ` · ${fmtMoney(sess.price2).txt} each` : ''}</span></th>` +
      `</tr>` +
      `<tr>` +
        `<th ${colThPlayer}>Player</th>` +
        `<th ${colThPl}>Pl</th><th ${colTh}>Coll</th><th ${colTh}>Credit</th>` +
        `<th ${colThPlSep}>Pl</th><th ${colTh}>Coll</th><th ${colTh}>Credit</th>` +
      `</tr>` +
    `</thead>` +
    `<tbody>${rows}</tbody>` +
    `</table>`;

  return `<div style="background:${C.bg};padding:0 0 18px;">` +
    `<div style="max-width:520px;margin:0 auto;">${titleBar}${table}</div>` +
    `</div>`;
}

async function updatePage() {
  // Build per-day pages (docs/fri/, docs/mon/) + a landing index. Commit + push.
  async function tryFetch(m) {
    try {
      await readHeaders(m); await readSessions(m);
      return loadState()[m]?.sess || null;
    } catch (e) {
      console.error(`${m}: ${e.message} — skipping`);
      return null;
    }
  }
  const friSess = await tryFetch('fri');
  const monSess = await tryFetch('mon');

  const updated = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

  const dayPage = (mode, title, sess) => {
    const stylesPath = '../styles.css';
    const friActive = mode === 'fri' ? ' class="active"' : '';
    const monActive = mode === 'mon' ? ' class="active"' : '';
    const body = sess
      ? buildPageTable(sess)
      : `<div class="empty">No session data yet.</div>`;
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${esc(title)}</title>
<link rel="stylesheet" href="${stylesPath}">
</head>
<body>
<header class="site-header">
  <div class="site-header-inner">
    <a class="site-title" href="../">Footy Credit</a>
    <nav class="site-nav">
      <a href="../mon/"${monActive}>Monday</a>
      <a href="../fri/"${friActive}>Friday</a>
    </nav>
  </div>
</header>
<main>
  <div class="hero">
    <h1>${esc(title)}</h1>
    <p class="tagline">Credit standings — last two sessions.</p>
  </div>
  ${body}
</main>
<footer class="site-footer">Updated ${esc(updated)}</footer>
</body>
</html>
`;
  };

  const indexDoc = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Footy Credit</title>
<link rel="stylesheet" href="styles.css">
</head>
<body>
<header class="site-header">
  <div class="site-header-inner">
    <a class="site-title" href="./">Footy Credit</a>
    <nav class="site-nav">
      <a href="mon/">Monday</a>
      <a href="fri/">Friday</a>
    </nav>
  </div>
</header>
<main>
  <div class="hero">
    <h1>Footy Credit</h1>
    <p class="tagline">Running credit for the Friday and Monday 5-a-side groups.</p>
  </div>
  <div class="day-grid">
    <a class="day-card" href="mon/">
      <span class="day-label">MON</span>
      <span class="day-title">Monday</span>
      <span class="day-arrow">&rarr;</span>
    </a>
    <a class="day-card" href="fri/">
      <span class="day-label">FRI</span>
      <span class="day-title">Friday</span>
      <span class="day-arrow">&rarr;</span>
    </a>
  </div>
</main>
<footer class="site-footer">Updated ${esc(updated)}</footer>
</body>
</html>
`;

  const docsDir = path.join(process.cwd(), 'docs');
  fs.mkdirSync(path.join(docsDir, 'fri'), { recursive: true });
  fs.mkdirSync(path.join(docsDir, 'mon'), { recursive: true });
  fs.writeFileSync(path.join(docsDir, 'index.html'), indexDoc);
  fs.writeFileSync(path.join(docsDir, 'fri', 'index.html'), dayPage('fri', 'Friday', friSess));
  fs.writeFileSync(path.join(docsDir, 'mon', 'index.html'), dayPage('mon', 'Monday', monSess));
  fs.writeFileSync(path.join(docsDir, '.nojekyll'), '');
  console.log(`Wrote docs/index.html, docs/fri/index.html, docs/mon/index.html`);

  const { execSync } = await import('node:child_process');
  const sh = (cmd) => execSync(cmd, { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  try {
    sh('git add docs');
    if (fs.existsSync(path.join(process.cwd(), 'data'))) sh('git add data');
    const staged = sh('git diff --cached --name-only');
    if (!staged) { console.log('No page changes to commit.'); return; }
    sh(`git commit -m "Update credit pages ${updated}"`);
    sh('git push');
    console.log('Pages committed + pushed.');
  } catch (e) {
    console.error('Git step failed:', e.stderr?.toString() || e.message);
  }
}

async function runAll(mode, rowVals) {
  console.log(`\n=== Running full ${mode}-credit workflow ===\n`);
  await readHeaders(mode);
  await copyColumns(mode);
  await writePlayed(mode, rowVals);
  await recordActual(mode, rowVals);
  await hideOld(mode);
  await readSessions(mode);
  buildEmail(mode);
  await sendPreview(mode);
  await sendEmail(mode);
  try { await updatePage(); } catch (e) { console.error('update-page failed:', e.message); }
  console.log('\n=== Done! ===');
}

// ─── Pick: Monday selection rule (private trial) ───────────────────────────────
//
// Rule under trial (not published to the group):
//   Reply by 18:00 on the day the list goes out (normally Tuesday). Everyone who
//   replies by then is ranked: (1) missed out within their priority weeks, last
//   week's first, (2) everyone else, by reply time. The organiser is ranked like
//   anyone else but listed first in the tally, with a flag if the rule leaves
//   them out (their call). Missed out = on the reserves line of the
//   organiser's last list and didn't play. Priority is used up by the next game
//   played; how long an unused priority waits depends on attendance: see
//   PICK.priorityWeeks. Top 10 play; the rest are reserves in
//   order. Replies after the cut-off rank below every on-time reply. People who
//   only offered to be a reserve go last. Among on-time replies that aren't owed,
//   regulars and anyone who missed out within their priority weeks (priority
//   already used) get a head start on reply time: see PICK.regularHeadStart and
//   PICK.missedHeadStart. Attendance is a weighted rate over the
//   last 104 sessions, each session counting half as much per 26 sessions of age
//   (missing out counts as attended). Counts over 8, 26 and 52 are shown for info.

const PICK = {
  cutoffHour: 18,
  windows: [8, 26, 52],    // counts shown for info
  lookback: 104,           // sessions in the weighted rate
  halfLife: 26,            // a session's weight halves every 26 sessions
  // Weeks an unused priority lasts after being left out, by weighted attendance.
  priorityWeeks: [[0.6, 4], [0.5, 3], [0.3, 2], [0, 1]],
  // Head starts on reply time (minutes) for on-time replies that aren't owed.
  regularHeadStart: { minRate: 0.6, minutes: 60 },
  missedHeadStart: 60,     // missed out within priority weeks, priority already used
  organiserEmail: 'thejgs@gmail.com',
  ignoreEmails: ['thejgs231@gmail.com'],   // John's test account
  playerRows: [10, 40],
};

function playersPath(mode) { return path.join(process.cwd(), `players.${mode}.json`); }
function ledgerPath(mode) { return path.join(process.cwd(), 'data', `${mode}-picks.json`); }

function loadPlayers(mode) {
  try { return JSON.parse(fs.readFileSync(playersPath(mode), 'utf8')); }
  catch (e) { throw new Error(`Cannot read ${playersPath(mode)}: ${e.message}`); }
}
function loadLedger(mode) {
  try { return JSON.parse(fs.readFileSync(ledgerPath(mode), 'utf8')); } catch { return {}; }
}
function saveLedger(mode, ledger) {
  fs.mkdirSync(path.dirname(ledgerPath(mode)), { recursive: true });
  fs.writeFileSync(ledgerPath(mode), JSON.stringify(ledger, null, 2) + '\n');
}

const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function fmtSheetDate(d) { return `${d.getDate()} ${MONTHS[d.getMonth()]} ${String(d.getFullYear()).slice(-2)}`; }
function parseSheetDate(s) {
  const m = /^(\d+) (\w{3}) (\d{2})$/.exec(String(s).trim());
  if (!m) return null;
  return new Date(2000 + Number(m[3]), MONTHS.indexOf(m[2]), Number(m[1]));
}
function nextMonday(from) {
  const d = new Date(from); d.setHours(0, 0, 0, 0);
  const add = ((8 - d.getDay()) % 7) || 7;
  d.setDate(d.getDate() + add);
  return d;
}
function fmtTime(d) {
  return d.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function parseFrom(from) {
  const m = /^(.*?)\s*<([^>]+)>\s*$/.exec(from || '');
  const name = (m ? m[1] : '').replace(/^["']|["']$/g, '').replace(/^'|'\s+via\s+.*$/i, '').trim();
  const email = (m ? m[2] : from || '').trim().toLowerCase();
  return { name, email };
}

function htmlToText(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"');
}
function getBodyAny(payload) {
  const plain = getBody(payload);
  if (plain.trim()) return plain;
  const html = (function walk(p) {
    let t = '';
    if (p.mimeType === 'text/html' && p.body?.data) t += decodeBase64Url(p.body.data);
    (p.parts || []).forEach(x => { t += walk(x); });
    return t;
  })(payload);
  return htmlToText(html);
}

// Keep only the new content of a reply: stop at quoted text or signatures.
function contentLines(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/​|﻿/g, '').trim();
    if (!line) continue;
    if (line.startsWith('>')) break;
    if (/^(on .+ wrote:?$|from:|sent from|sent:|-{2,}$|_{5,}|am \d{2}\.\d{2}\.\d{4} um)/i.test(line)) break;
    if (/^(yahoo mail:|regards|best regards|cheers|thanks!?$|thank you$)/i.test(line)) break;
    out.push(line);
  }
  return out;
}

function findPlayer(players, { email, name }) {
  const e = (email || '').toLowerCase();
  const n = (name || '').toLowerCase().trim();
  return players.find(p => p.aliases.includes(e))
      || players.find(p => n && p.aliases.includes(n))
      || players.find(p => n && p.name.toLowerCase() === n)
      || null;
}
function findByToken(players, token) {
  const t = token.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!t) return null;
  return players.find(p => p.aliases.includes(t) || p.short === t)
      || players.find(p => p.name.toLowerCase().split(' ')[0] === t)
      || null;
}

function classifyReply(lines) {
  // "Sent from my iPhone" can be glued to the reply ("YesSent from my iPhone").
  const s = lines.slice(0, 3).join(' ').toLowerCase().replace(/sent from my \w+/g, ' ');
  if (!s.trim()) return 'empty';
  if (/reacted via gmail/.test(s)) return 'ignore';
  if (/\b(sorry|drop|pull(ing)? out|can'?t|cannot|unable|away|sit this one out|not available|have to miss)\b/.test(s)) return 'drop';
  if (/\b(reserve|bench|waiting list|if (you are|you're) short|if short|standby|sub if needed)\b/.test(s)) return 'reserve';
  if (/(\byes\b|\byep\b|\byeah\b|\bin please\b|\bi'?m in\b|\bcount me in\b|\+1|\bavailable\b|love to play|\bcan (play|make it)\b|\bplease\b|^in\b|\bin\b.*\bfor\b)/.test(s)) return 'yes';
  return 'unknown';
}

async function findSignupThread(mode) {
  const { groupEmail } = CONFIG[mode];
  const q = encodeURIComponent(`to:${groupEmail} subject:"mondays list" newer_than:14d`);
  const data = await gFetch(`https://gmail.googleapis.com/gmail/v1/users/me/threads?q=${q}&maxResults=10`);
  const candidates = [];
  for (const t of data.threads || []) {
    const th = await gFetch(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${t.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=Date`);
    const first = th.messages?.[0];
    const hdr = (n) => first?.payload?.headers?.find(h => h.name === n)?.value || '';
    const subject = hdr('Subject');
    if (!/mondays list/i.test(subject) || /credit/i.test(subject)) continue;
    candidates.push({ threadId: t.id, subject, date: new Date(hdr('Date')), count: th.messages.length });
  }
  candidates.sort((a, b) => b.date - a.date);
  if (!candidates.length) throw new Error('No "Mondays list" thread found in the last 14 days');
  return candidates[0];
}

async function fetchThreadMessages(threadId) {
  const data = await gFetch(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${threadId}?format=full`);
  return (data.messages || []).map(msg => {
    const hdr = (n) => msg.payload?.headers?.find(h => h.name === n)?.value || '';
    const { name, email } = parseFrom(hdr('From'));
    const body = getBodyAny(msg.payload);
    return { id: msg.id, fromName: name, fromEmail: email, date: new Date(hdr('Date')), body, lines: contentLines(body) };
  }).sort((a, b) => a.date - b.date);
}

// Walk the thread in time order and build the sign-up list.
function parseSignups(messages, players) {
  const signups = new Map();   // row -> { at, reserveOnly, via }
  const guests = [];           // { name, email, at }
  const notes = [];            // human-readable log of what was understood
  const unknown = [];          // messages the parser could not interpret

  const signUp = (p, at, via, reserveOnly = false) => {
    const cur = signups.get(p.row);
    if (cur && !cur.dropped) { if (cur.reserveOnly && !reserveOnly) cur.reserveOnly = false; return; }
    signups.set(p.row, { at, via, reserveOnly, dropped: false });
    notes.push(`${fmtTime(at)}  + ${p.name}${reserveOnly ? ' (reserve only)' : ''}  [${via}]`);
  };
  const dropOut = (p, at, via) => {
    const cur = signups.get(p.row);
    if (!cur || cur.dropped) return;
    cur.dropped = true; cur.droppedAt = at;
    notes.push(`${fmtTime(at)}  - ${p.name}  [${via}]`);
  };

  messages.forEach((m, idx) => {
    if (PICK.ignoreEmails.includes(m.fromEmail)) return;
    const isOrganiser = m.fromEmail === PICK.organiserEmail;
    const player = findPlayer(players, { email: m.fromEmail, name: m.fromName });

    if (isOrganiser) {
      if (idx === 0 && player) signUp(player, m.date, 'organiser');
      for (const line of m.lines) {
        const swap = /^(.+?)\s+out\s*,\s*(.+?)\s+in\b/i.exec(line);
        const onlyOut = /^(.+?)\s+out\s*$/i.exec(line);
        const onlyIn = /^(.+?)\s+in\s*$/i.exec(line);
        const apply = (tok, fn) => {
          const p = findByToken(players, tok);
          if (p) fn(p, m.date, 'organiser'); else unknown.push(`${fmtTime(m.date)}  organiser named "${tok}" — not matched to a player`);
        };
        if (swap) { apply(swap[1], dropOut); apply(swap[2], signUp); }
        else if (onlyOut) apply(onlyOut[1], dropOut);
        else if (onlyIn) apply(onlyIn[1], signUp);
      }
      return;
    }

    const kind = classifyReply(m.lines);
    const who = player ? player.name : `${m.fromName || m.fromEmail} (not on sheet)`;
    if (kind === 'ignore') return;
    if (!player) {
      if (kind === 'yes' || kind === 'empty' || kind === 'reserve') guests.push({ name: m.fromName, email: m.fromEmail, at: m.date, kind });
      else if (kind !== 'drop') unknown.push(`${fmtTime(m.date)}  ${who}: "${m.lines[0] || ''}"`);
      return;
    }
    if (kind === 'yes' || kind === 'empty') signUp(player, m.date, kind === 'empty' ? 'reply (no text)' : 'reply');
    else if (kind === 'reserve') signUp(player, m.date, 'reply', true);
    else if (kind === 'drop') dropOut(player, m.date, 'reply');
    else {
      const cur = signups.get(player.row);
      unknown.push(`${fmtTime(m.date)}  ${who}${cur && !cur.dropped ? ' (already signed up)' : ''}: "${(m.lines[0] || '').slice(0, 80)}"`);
    }
  });

  return { signups, guests, notes, unknown };
}

// All filled session columns (hidden or not), newest first. Excludes the blank template.
async function sessionColumns(mode) {
  const { spreadsheetId } = CONFIG[mode];
  const data = await gFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets(data(rowData(values(formattedValue))))&ranges=Credit!7:8&includeGridData=true`
  );
  const rows = data.sheets?.[0]?.data?.[0]?.rowData || [];
  const r7 = rows[0]?.values || [], r8 = rows[1]?.values || [];
  const cols = [];
  r7.forEach((cell, col) => {
    const date = cell?.formattedValue || '';
    const cnt = (r8[col]?.formattedValue || '').trim();
    if (/^\d+ \w+ \d+$/.test(date) && cnt && !cnt.startsWith('-') && Number(cnt) > 0) cols.push({ col, date, count: Number(cnt) });
  });
  return cols.sort((a, b) => b.col - a.col);
}

// Map row -> array of 0/1 for the given session columns (same order as cols).
async function attendance(mode, cols) {
  const { spreadsheetId } = CONFIG[mode];
  const [r0, r1] = PICK.playerRows;
  const ranges = cols.map(c => 'ranges=' + encodeURIComponent(`Credit!${colIdx2Letter(c.col)}${r0}:${colIdx2Letter(c.col)}${r1}`)).join('&');
  const { valueRanges } = await gFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchGet?${ranges}&valueRenderOption=UNFORMATTED_VALUE`
  );
  const byRow = new Map();
  for (let row = r0; row <= r1; row++) {
    byRow.set(row, valueRanges.map(vr => (Number(vr.values?.[row - r0]?.[0]) > 0 ? 1 : 0)));
  }
  return byRow;
}

// Recent sessions count more, but a short run can't outweigh a long record.
function attendanceRate(played) {
  let w = 0, c = 0;
  played.slice(0, PICK.lookback).forEach((v, i) => {
    const k = Math.pow(0.5, i / PICK.halfLife);
    w += k; c += k * v;
  });
  return w ? c / w : 0;
}

function priorityWeeks(played) {
  const rate = attendanceRate(played);
  return PICK.priorityWeeks.find(([min]) => rate >= min)[1];
}

function attendanceText(played) {
  const wins = PICK.windows.map(n => {
    const slice = played.slice(0, n);
    return { n: slice.length, c: slice.reduce((a, b) => a + b, 0) };
  }).filter(w => w.n > 0);
  return wins.map(w => `${w.c}/${w.n}`).join(', ') + ` (${Math.floor(100 * attendanceRate(played))}%)`;
}

// Reserves on the organiser's last list in the thread that has a reserves line
// (later teams posts don't). The list is often an inline edit of a quoted earlier
// list, so quote markers are stripped; lists quoted under someone else's
// "On ... wrote:" are ignored.
function finalReserves(messages, players) {
  let reserves = [];
  for (const m of messages.filter(m => m.fromEmail === PICK.organiserEmail)) {
    let rows = [], after = false;
    for (const raw of (m.body || '').split(/\r?\n/)) {
      const line = raw.replace(/^[>\s]+/, '').trim();
      if (!line) continue;
      if (/^on .+(wrote:?|<[^>]+@[^>]+>,?)$/i.test(line) && !line.toLowerCase().includes(PICK.organiserEmail)) break;
      if (/^reserves?:?$/i.test(line)) { after = true; continue; }
      const p = findByToken(players, line);
      if (p) { rows.push({ row: p.row, reserve: after }); continue; }
      if (rows.length >= 5) break;   // end of the newest list
      rows = []; after = false;       // stray text before the list
    }
    if (rows.length >= 5 && after) reserves = rows.filter(r => r.reserve).map(r => r.row);
  }
  return reserves;
}

// Missed out = on the reserves line of the organiser's last list and didn't play.
// Worked out once per finished week (needs the sheet) and kept in the ledger.
async function ledgerMissedOut(ledger, cols, att, players) {
  let changed = false;
  for (const [i, c] of cols.entries()) {
    const e = ledger[c.date];
    if (!e?.thread || e.missedOut) continue;
    const reserves = finalReserves(await fetchThreadMessages(e.thread), players);
    e.missedOut = reserves.filter(r => !att.get(r)?.[i]);
    changed = true;
  }
  return changed;
}

function parseCutoff(str, fallback) {
  if (!str) return fallback;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(str);
  if (!m) throw new Error('--cutoff must be "YYYY-MM-DD HH:MM"');
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
}

async function pick(mode, args) {
  if (mode !== 'mon') throw new Error('pick is only set up for Monday');
  const save = !args.includes('--no-save');
  const verbose = args.includes('--verbose');
  const cutoffArg = args[args.indexOf('--cutoff') + 1];
  const players = loadPlayers(mode);
  const byRow = new Map(players.map(p => [p.row, p]));

  const threadArg = args.includes('--thread') ? args[args.indexOf('--thread') + 1] : null;
  const thread = threadArg ? { threadId: threadArg, subject: '(given thread)' } : await findSignupThread(mode);
  const messages = await fetchThreadMessages(thread.threadId);
  const sent = messages[0].date;
  const sessionDate = fmtSheetDate(nextMonday(sent));
  const cutoff = parseCutoff(args.includes('--cutoff') ? cutoffArg : null,
    new Date(sent.getFullYear(), sent.getMonth(), sent.getDate(), PICK.cutoffHour, 0));

  console.log(`\nThread: "${thread.subject}" — ${messages.length} messages, sent ${fmtTime(sent)}`);
  console.log(`Session: ${sessionDate}    Cut-off: ${fmtTime(cutoff)}\n`);

  const { signups, guests, notes, unknown } = parseSignups(messages, players);

  // Attendance up to (not including) this session.
  const allCols = await sessionColumns(mode);
  const cols = allCols.filter(c => parseSheetDate(c.date) < parseSheetDate(sessionDate)).slice(0, PICK.lookback);
  const att = await attendance(mode, cols);
  // Copy before missed-out weeks are counted as attended: used to tell whether a
  // priority has been used up by playing.
  const played = new Map([...att].map(([r, a]) => [r, [...a]]));
  // Missing out counts as attended, so a keen newcomer isn't stuck alternating
  // between owed and bumped.
  const ledger = loadLedger(mode);
  if (await ledgerMissedOut(ledger, cols, att, players)) saveLedger(mode, ledger);
  cols.forEach((c, i) => (ledger[c.date]?.missedOut || []).forEach(r => {
    const a = att.get(r);
    if (a) a[i] = 1;
  }));
  // Sign-ups John made outside the thread: ledger[session].manual = [{ row, at, owed }].
  const manual = ledger[sessionDate]?.manual || [];
  manual.forEach(m => {
    const cur = signups.get(m.row);
    if (cur && !cur.dropped) return;
    signups.set(m.row, { at: new Date(m.at), via: 'manual', reserveOnly: false, dropped: false });
    notes.push(`${fmtTime(new Date(m.at))}  + ${byRow.get(m.row)?.name || m.row}  [manual]`);
  });
  // If this session is already on the sheet (backfill), take the actual 10 from it.
  const thisCol = allCols.find(c => c.date === sessionDate);
  const actualRows = thisCol ? [...(await attendance(mode, [thisCol])).entries()].filter(([, v]) => v[0]).map(([r]) => r) : null;

  // Owed: missed out within their priority weeks and haven't played since.
  const weekMs = 7 * 24 * 3600 * 1000;
  const owedFrom = new Map();  // row -> { date, weeks }
  const usedFrom = new Map();  // same, but priority already used by playing
  Object.keys(ledger)
    .filter(k => parseSheetDate(k) && parseSheetDate(k) < parseSheetDate(sessionDate))
    .sort((a, b) => parseSheetDate(b) - parseSheetDate(a))
    .forEach(k => {
      const e = ledger[k];
      const leftOut = e.missedOut || [];
      const ago = Math.round((parseSheetDate(sessionDate) - parseSheetDate(k)) / weekMs);
      const ik = cols.findIndex(c => c.date === k);
      leftOut.forEach(r => {
        if (owedFrom.has(r) || usedFrom.has(r)) return;  // most recent left-out week wins
        const weeks = priorityWeeks(att.get(r) || []);
        if (ago > weeks) return;
        const used = ik > 0 && (played.get(r) || []).slice(0, ik).some(Boolean);
        (used ? usedFrom : owedFrom).set(r, { date: k, weeks, ago });
      });
    });
  manual.filter(m => m.owed && !owedFrom.has(m.row)).forEach(m => owedFrom.set(m.row, { manual: true }));

  const entries = [...signups.entries()].filter(([, s]) => !s.dropped).map(([row, s]) => {
    const p = byRow.get(row);
    const text = attendanceText(att.get(row) || []);
    const owed = owedFrom.get(row);
    const late = s.at > cutoff;
    const tier = s.reserveOnly ? 4 : owed ? 1 : 2;
    const lastWeek = owed?.ago === 1;
    // Head start for on-time, not-owed replies.
    const why = [];
    let head = 0;
    if (tier === 2 && !late) {
      if (attendanceRate(att.get(row) || []) >= PICK.regularHeadStart.minRate) {
        head += PICK.regularHeadStart.minutes; why.push('regular');
      }
      const used = usedFrom.get(row);
      if (used) { head += PICK.missedHeadStart; why.push(`missed out ${used.date}`); }
    }
    const rankAt = new Date(s.at - head * 60000);
    const reason = s.reserveOnly ? 'offered reserve only'
      : (owed?.manual ? 'priority given by John, '
        : owed ? `missed out ${owed.date} (priority ${owed.weeks} wk${owed.weeks > 1 ? 's' : ''}), ` : '')
      + (head ? `head start ${head / 60}h (${why.join(' + ')}) → ${fmtTime(rankAt).split(', ')[1]}, ` : '') + text;
    return { row, p, s, tier, late, lastWeek, reason, rankAt };
  });
  entries.sort((a, b) =>
    (a.s.reserveOnly - b.s.reserveOnly) || (a.late - b.late)
    || (a.late ? 0 : (a.tier - b.tier) || (b.lastWeek - a.lastWeek))
    || (a.late ? a.s.at - b.s.at : a.rankAt - b.rankAt));

  const picked = entries.slice(0, 10), reserves = entries.slice(10);
  const tierName = { 1: 'owed', 2: 'on time', 4: 'reserve-only' };

  console.log('Sign-ups in rank order:');
  entries.forEach((e, i) => {
    const marker = i === 10 ? '  ---------- 10 / 11 ----------\n' : '';
    const flag = e.late ? '  LATE' : '';
    console.log(`${marker}  ${String(i + 1).padStart(2)}. ${e.p.name.padEnd(20)} ${(e.late && e.tier !== 4 ? 'late' : tierName[e.tier]).padEnd(12)} ${fmtTime(e.s.at)}${flag}   ${e.reason}`);
  });
  // Owed players who haven't replied: an on-time reply would put them in the top
  // group, so it may be worth waiting before finalising the list.
  const owedSilent = [...owedFrom.entries()].filter(([row]) => !signups.has(row) && byRow.has(row));
  if (owedSilent.length) {
    console.log('\nOwed but not replied yet (an on-time reply goes straight into the owed group):');
    owedSilent.sort(([, a], [, b]) => (a.ago || 0) - (b.ago || 0)).forEach(([row, o]) => {
      const p = byRow.get(row);
      const left = o.manual ? 'priority given by John'
        : `missed out ${o.date}, priority ${o.weeks} wk${o.weeks > 1 ? 's' : ''}${o.ago === o.weeks ? ', last week it applies' : ''}`;
      console.log(`  ${p.name.padEnd(20)} ${left}, ${attendanceText(att.get(row) || [])}`);
    });
  }
  if (verbose) {
    console.log('\nParse log:');
    notes.forEach(n => console.log(`  ${n}`));
  }
  if (guests.length) {
    console.log('\nNot on the sheet (guests):');
    guests.forEach(g => console.log(`  ${g.name || g.email}  ${fmtTime(g.at)}  ${g.kind}`));
  }
  if (unknown.length) {
    console.log('\nCould not interpret (check by eye):');
    unknown.forEach(u => console.log(`  ${u}`));
  }
  // The organiser goes first in whichever line the rule puts them.
  const isOrg = e => e.p.aliases?.includes(PICK.organiserEmail);
  const orgFirst = list => [...list.filter(isOrg), ...list.filter(e => !isOrg(e))];
  const org = entries.findIndex(isOrg);
  if (org >= 10) {
    console.log(`\nFLAG: under the rule the organiser (${entries[org].p.name}) is a reserve, rank ${org + 1}.`);
    console.log(`  Your call: if you play, ${picked[9].p.name} drops to first reserve.`);
  }
  console.log('\nTally to paste:');
  console.log(`  ${orgFirst(picked).map(e => e.p.short).join(' ')}`);
  if (reserves.length) console.log(`  reserves ${orgFirst(reserves).map(e => e.p.short).join(' ')}`);
  console.log(`\nAttendance window: ${cols.length} sessions (${cols[cols.length - 1]?.date} → ${cols[0]?.date})`);
  console.log(`\nAttendance bands (weighted over ${PICK.lookback} sessions, half-life ${PICK.halfLife}; left out counts as attended):`);
  const rated = players.map(p => ({ p, a: att.get(p.row) || [] })).filter(x => x.a.some(Boolean))
    .map(x => ({ ...x, rate: attendanceRate(x.a) })).sort((x, y) => y.rate - x.rate);
  for (let b = 9; b >= 0; b--) {
    const inBand = rated.filter(x => Math.min(9, Math.floor(x.rate * 10)) === b);
    const label = `${b * 10}-${b === 9 ? 100 : b * 10 + 9}%`.padStart(8);
    console.log(`  ${label}  ${inBand.map(x => `${x.p.name} ${attendanceText(x.a)}`).join(' · ') || '-'}`);
  }
  if (actualRows) console.log(`Actual players already on sheet for ${sessionDate}: ${actualRows.map(r => byRow.get(r)?.short || r).join(' ')}`);

  if (save) {
    ledger[sessionDate] = {
      ...(ledger[sessionDate] || {}),
      thread: thread.threadId,
      cutoff: cutoff.toISOString(),
      signups: entries.map(e => e.row),
      suggested: { picked: picked.map(e => e.row), reserves: reserves.map(e => e.row) },
      reasons: Object.fromEntries(entries.map(e => [e.row, `${tierName[e.tier]}${e.late ? ' (late)' : ''}: ${e.reason}`])),
      guests: guests.map(g => g.name || g.email),
      log: notes,
      ...(actualRows ? { actual: actualRows } : {}),
    };
    saveLedger(mode, ledger);
    console.log(`Saved suggestion to ${path.relative(process.cwd(), ledgerPath(mode))} under "${sessionDate}"`);
  } else {
    console.log('Not saved (--no-save)');
  }
  return { picked, reserves };
}

// Called from run-all so the trial ledger records who actually played. Also keeps
// the sign-up thread, so the week's reserves count as missed out even when
// `mon pick` wasn't run that week.
async function recordActual(mode, rowVals) {
  if (mode !== 'mon') return;
  const { sess2Date } = loadState()[mode] || {};
  if (!sess2Date) return;
  const ledger = loadLedger(mode);
  const rows = rowVals.map(rv => Number(rv.split(':')[0])).filter(Boolean);
  const entry = { ...(ledger[sess2Date] || {}), actual: rows };
  if (!entry.thread) {
    try {
      const t = await findSignupThread(mode);
      if (fmtSheetDate(nextMonday(t.date)) === sess2Date) entry.thread = t.threadId;
      else console.log(`Sign-up thread "${t.subject}" isn't for ${sess2Date}; thread not recorded`);
    } catch (e) {
      console.log(`Couldn't find sign-up thread (${e.message}); thread not recorded`);
    }
  }
  ledger[sess2Date] = entry;
  saveLedger(mode, ledger);
  console.log(`Recorded actual players${entry.thread ? ' and thread' : ''} for ${sess2Date} in trial ledger`);
}

function pickReport(mode) {
  const players = loadPlayers(mode);
  const byRow = new Map(players.map(p => [p.row, p]));
  const short = (r) => byRow.get(r)?.short || `row${r}`;
  const ledger = loadLedger(mode);
  const keys = Object.keys(ledger).filter(parseSheetDate).sort((a, b) => parseSheetDate(a) - parseSheetDate(b));
  if (!keys.length) { console.log('Trial ledger is empty.'); return; }

  let sessions = 0, matches = 0;
  for (const k of keys) {
    const e = ledger[k];
    console.log(`\n${k}`);
    if (e.suggested) console.log(`  rule:    ${e.suggested.picked.map(short).join(' ')}${e.suggested.reserves.length ? `   | reserves ${e.suggested.reserves.map(short).join(' ')}` : ''}`);
    else console.log('  rule:    (pick not run)');
    if (e.actual) console.log(`  actual:  ${e.actual.map(short).join(' ')}`);
    else console.log('  actual:  (credit not run yet)');
    if (e.suggested && e.actual) {
      sessions++;
      const ruleOnly = e.suggested.picked.filter(r => !e.actual.includes(r));
      const actualOnly = e.actual.filter(r => !e.suggested.picked.includes(r));
      if (!ruleOnly.length && !actualOnly.length) { matches++; console.log('  same 10'); }
      else {
        ruleOnly.forEach(r => console.log(`  rule picked, didn't play:  ${byRow.get(r)?.name || r}  — ${e.reasons?.[r] || ''}`));
        actualOnly.forEach(r => console.log(`  played, rule left out:     ${byRow.get(r)?.name || r}  — ${e.reasons?.[r] || 'not in sign-ups the rule saw'}`));
      }
    }
    if (e.guests?.length) console.log(`  guests seen: ${e.guests.join(', ')}`);
  }
  if (sessions) console.log(`\n${matches}/${sessions} sessions where the rule matched the actual 10 exactly.`);
}

// ─── CLI ───────────────────────────────────────────────────────────────────────

// ─── Payments (Starling, read-only) ───────────────────────────────────────────
// `payments` lists incoming transfers not yet handled and suggests who paid and for
// which day. Nothing touches the sheet until John confirms and `payments apply` runs.
// Token, handled-transfer state and learned payer names live in ~/.config/footy,
// never in the repo.

const FOOTY_DIR = path.join(os.homedir(), '.config', 'footy');
const STARLING_TOKEN = path.join(FOOTY_DIR, 'starling-token');
const PAY_STATE = path.join(FOOTY_DIR, 'payments-state.json');
const PAYERS = path.join(FOOTY_DIR, 'payers.json');   // payer name -> { mon: row } / { fri: row }

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
}

async function starling(pathname) {
  let token;
  try { token = fs.readFileSync(STARLING_TOKEN, 'utf8').trim(); }
  catch { throw new Error(`No Starling token at ${STARLING_TOKEN}`); }
  const res = await fetch(`https://api.starlingbank.com${pathname}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Starling ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

const normName = s => (s || '').toLowerCase().replace(/[^a-z0-9& ]+/g, ' ').replace(/\s+/g, ' ').trim();
const pounds = minor => `£${(minor / 100).toFixed(2)}`;

// "FRI", "MON", "FRI 20 MON 30", "fri £20 / mon £30". Returns [{ day, minor|null }] or null.
function parseReference(ref) {
  const r = (ref || '').toLowerCase();
  const parts = [...r.matchAll(/\b(fri|friday|mon|monday|mnf)\b\s*[:=]?\s*£?\s*(\d+(?:\.\d{1,2})?)?/g)]
    .map(m => ({ day: m[1] === "mnf" ? "mon" : m[1].slice(0, 3), minor: m[2] ? Math.round(Number(m[2]) * 100) : null }));
  return parts.length ? parts : null;
}

// Candidate players for a payer name: learned name first, then aliases, then
// surname + first initial, then a single distinctive name.
function matchPayer(name, players, learned, day) {
  const n = normName(name);
  if (learned[n]?.[day]) return { rows: [learned[n][day]], how: 'learned' };
  const exact = players.filter(p => p.aliases.map(normName).includes(n) || normName(p.name) === n);
  if (exact.length) return { rows: exact.map(p => p.row), how: 'name' };
  // Bank names come as "HUGHES SJ", "LUKE H", "HARNW J", "WINNARD S&A": tokens may be
  // initials, a cut-off surname, or a couple joined with &.
  const toks = n.replace(/&/g, ' ').split(' ').filter(t => t && !['mr', 'mrs', 'ms', 'dr'].includes(t));
  const fits = (first, last) =>
    // surname (or a cut-off of it, 4+ letters) plus a first-name initial
    toks.some((t, i) => (t === last || t.length >= 4 && last.startsWith(t))
      && toks.some((u, j) => j !== i && u[0] === first[0]))
    // or full first name plus surname initial
    || (toks.includes(first) && toks.some(t => t.length === 1 && t === last[0]));
  const hits = players.filter(p => {
    const variants = [p.name, ...p.aliases].map(normName).filter(a => a && !a.includes('@'));
    return variants.some(v => {
      const pt = v.split(' ');
      if (pt.length === 1) return pt[0].length >= 4 && toks.includes(pt[0]) && v === normName(p.name);
      const [first, last] = [pt[0], pt[pt.length - 1]];
      // "Alex L": full first name plus a surname starting with that letter
      if (last.length === 1) return first.length >= 3 && toks.includes(first) && toks.some(t => t !== first && t[0] === last);
      return last.length >= 3 ? fits(first, last) : false;
    });
  });
  return { rows: hits.map(p => p.row), how: hits.length === 1 ? 'guess' : hits.length ? 'ambiguous' : 'none' };
}

// Player named in the payment reference ("STEVE H KK MONDAY", "EUGENEK"). The
// organiser is skipped: people often put John's name as the reference.
function matchReference(ref, players) {
  const r = ' ' + normName(ref) + ' ';
  const squashed = r.replace(/ /g, '');
  const org = p => p.aliases.includes(PICK.organiserEmail) || /stirling/i.test(p.name);
  const hits = players.filter(p => !org(p)).filter(p => {
    const names = [...p.aliases, p.name].map(normName).filter(a => a && !a.includes('@') && a.length >= 3);
    return names.some(a => r.includes(` ${a} `) || (a.length >= 5 && squashed.startsWith(a.replace(/ /g, ''))));
  });
  return hits.length === 1 ? hits[0].row : null;
}

async function sheetPlayers(mode) {
  if (mode === 'mon') return loadPlayers('mon');
  const { spreadsheetId } = CONFIG.fri;
  const data = await gFetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Credit!A10:A42`);
  return (data.values || []).map((r, i) => ({ row: i + 10, name: (r[0] || '').trim() }))
    .filter(p => p.name && !/slush/i.test(p.name)).map(p => ({ ...p, aliases: [p.name.toLowerCase()] }));
}

// Friday money is Patrick's, so when it lands in John's account John credits the
// payer and debits himself on the Friday sheet by the same amount, settling with
// Patrick later. John's Friday row, found by name.
async function johnFriRow() {
  const hits = (await sheetPlayers('fri')).filter(p => /stirling/i.test(p.name));
  if (hits.length !== 1) throw new Error(`Can't find John's row on the Friday sheet (${hits.length} matches)`);
  return hits[0].row;
}
const signedPounds = minor => (minor < 0 ? '-' : '') + pounds(Math.abs(minor));

async function payments(args) {
  if (args[0] === 'apply') return paymentsApply(args.slice(1));
  if (args[0] === 'ignore') return paymentsMark(args.slice(1), 'ignored');
  if (args[0] === 'notify') return paymentsNotify(args.slice(1));
  const showAll = args.includes('--all');
  const days = args.includes('--days') ? Number(args[args.indexOf('--days') + 1]) : null;

  const state = readJson(PAY_STATE, { handled: {} });
  const learned = readJson(PAYERS, {});
  const since = days ? new Date(Date.now() - days * 864e5)
    : state.lastChecked ? new Date(new Date(state.lastChecked) - 14 * 864e5) : new Date(Date.now() - 14 * 864e5);
  const now = new Date();

  const { accounts } = await starling('/api/v2/accounts');
  const acc = accounts.find(a => a.accountType === 'PRIMARY') || accounts[0];
  const feed = await starling(`/api/v2/feed/account/${acc.accountUid}/category/${acc.defaultCategory}/transactions-between`
    + `?minTransactionTimestamp=${since.toISOString()}&maxTransactionTimestamp=${now.toISOString()}`);
  const incoming = (feed.feedItems || [])
    .filter(f => f.direction === 'IN' && f.status !== 'DECLINED' && f.status !== 'REVERSED')
    .filter(f => !['INTERNAL_TRANSFER', 'INTEREST_PAYMENT'].includes(f.source))
    .filter(f => !state.handled[f.feedItemUid])
    .sort((a, b) => new Date(a.transactionTime) - new Date(b.transactionTime));

  const players = { mon: await sheetPlayers('mon'), fri: await sheetPlayers('fri') };
  const byRow = { mon: new Map(players.mon.map(p => [p.row, p])), fri: new Map(players.fri.map(p => [p.row, p])) };
  const johnRow = await johnFriRow();
  const sessions = {}, recentCollected = {};
  for (const m of ['mon', 'fri']) {
    const cols = (await sessionColumns(m)).slice(0, 3);
    sessions[m] = cols[0];
    // Collected (column after Played) for the last 3 sessions, to spot payments
    // already entered by hand.
    const ranges = cols.map(c => `ranges=${encodeURIComponent(`Credit!${colIdx2Letter(c.col + 1)}10:${colIdx2Letter(c.col + 1)}42`)}`).join('&');
    const got = await gFetch(`https://sheets.googleapis.com/v4/spreadsheets/${CONFIG[m].spreadsheetId}/values:batchGet?${ranges}&valueRenderOption=UNFORMATTED_VALUE`);
    recentCollected[m] = new Map();
    (got.valueRanges || []).forEach((vr, i) => (vr.values || []).forEach((v, j) => {
      const amt = Number(v?.[0]);
      if (amt) {
        const row = j + 10;
        recentCollected[m].set(row, [...(recentCollected[m].get(row) || []), `£${amt.toFixed(2)} on ${cols[i].date}`]);
      }
    }));
  }

  console.log(`\nIncoming transfers not yet handled, since ${fmtTime(since)}:`);
  if (!incoming.length) console.log('  (none)');
  const pending = [], hidden = [];
  incoming.forEach((f, i) => {
    const n = i + 1;
    const minor = f.amount.minorUnits;
    const ref = f.reference || '';
    // No day in the reference: a payer learned for one day only pays for that day;
    // otherwise assume Monday.
    const knownDays = Object.keys(learned[normName(f.counterPartyName)] || {});
    const defaultDay = knownDays.length === 1 ? knownDays[0] : 'mon';
    const parts = parseReference(ref) || [{ day: defaultDay, minor: null }];
    const explicit = !!parseReference(ref);
    const known = parts.filter(p => p.minor != null).reduce((s, p) => s + p.minor, 0);
    const open = parts.filter(p => p.minor == null);
    if (open.length === 1) open[0].minor = minor - known;
    const splitOk = parts.every(p => p.minor != null && p.minor > 0) && parts.reduce((s, p) => s + p.minor, 0) === minor;

    const lines = [];
    const allocs = [];
    parts.forEach(p => {
      let m = matchPayer(f.counterPartyName, players[p.day], learned, p.day);
      if (m.how === 'none' || m.how === 'ambiguous') {
        const r = matchReference(ref, players[p.day]);
        if (r) m = { rows: [r], how: 'reference' };
      }
      const who = m.rows.map(r => `${byRow[p.day].get(r)?.name} (row ${r})`).join(' or ') || 'no player match';
      const note = { learned: '', name: '', guess: ', name guessed', reference: ', from the reference', ambiguous: ', AMBIGUOUS', none: '' }[m.how];
      lines.push(`${p.day === 'fri' ? 'Fri' : 'Mon'} ${p.minor != null ? pounds(p.minor) : '?'} → ${who}${note}`);
      if (m.rows.length === 1 && p.minor != null) allocs.push({ day: p.day, row: m.rows[0], minor: p.minor });
    });
    const flags = [];
    if (!explicit) flags.push(knownDays.length === 1
      ? `no FRI/MON reference: ${defaultDay === 'fri' ? 'Friday' : 'Monday'}, the only day this payer has paid for`
      : 'no FRI/MON reference: assumed Monday, could be something else');
    if (!splitOk) flags.push(`split doesn't add up to ${pounds(minor)}`);
    const friIn = allocs.filter(a => a.day === 'fri' && a.row !== johnRow).reduce((s, a) => s + a.minor, 0);
    if (friIn) flags.push(`Friday money: apply also takes ${pounds(friIn)} off John (Fri row ${johnRow}) to settle with Patrick`);
    else if (parts.some(p => p.day === 'fri')) flags.push('Friday money should go to Patrick');
    if (f.status !== 'SETTLED') flags.push(`status ${f.status}`);
    allocs.forEach(a => {
      const prev = recentCollected[a.day].get(a.row);
      if (prev) flags.push(`${a.day === 'fri' ? 'Fri' : 'Mon'} Collected already has ${prev.join(', ')}: entered by hand already?`);
    });
    const ready = splitOk && allocs.length === parts.length;

    const footyish = explicit || allocs.length > 0 || /foot|kk|5.?a.?side/i.test(ref);
    pending.push({ n, uid: f.feedItemUid, at: f.transactionTime, minor, payer: f.counterPartyName, ref, suggested: ready ? allocs : null });
    if (!footyish && !showAll) { hidden.push(n); return; }
    console.log(`\n  #${n}  ${fmtTime(new Date(f.transactionTime))}  ${pounds(minor)}  from "${f.counterPartyName}"  ref "${ref}"`);
    lines.forEach(l => console.log(`        ${l}`));
    flags.forEach(fl => console.log(`        ! ${fl}`));
    console.log(`        suggested: ${ready ? allocs.map(a => `${a.day}:${a.row}:${(a.minor / 100).toFixed(2)}`).join(',') : '(needs a decision)'}`);
  });
  if (hidden.length) console.log(`\n  ${hidden.length} other incoming transfer(s) hidden: no player match and no footy reference (#${hidden.join(', #')}). Show with --all.`);

  for (const m of ['mon', 'fri']) console.log(`\nApply would add to ${m === 'mon' ? 'Monday' : 'Friday'} Collected for ${sessions[m]?.date} (latest played session).`);
  console.log('\nNothing written. To record, after John confirms:');
  console.log('  node footy-credit.mjs mon payments apply 1,3            (use the suggestions)');
  console.log('  node footy-credit.mjs mon payments apply 2=mon:15:20.00,fri:16:10.00   (override)');
  console.log('  node footy-credit.mjs mon payments ignore 4,5           (not footy; stop showing)');
  state.pending = pending;
  state.lastListed = now.toISOString();
  writeJson(PAY_STATE, state);
}

function paymentsMark(spec, status) {
  const state = readJson(PAY_STATE, { handled: {} });
  const nums = (spec[0] || '').split(',').map(Number).filter(Boolean);
  for (const n of nums) {
    const p = state.pending?.find(x => x.n === n);
    if (!p) throw new Error(`#${n} isn't in the last listing; run payments again`);
    state.handled[p.uid] = { status, at: p.at, minor: p.minor, payer: p.payer, ref: p.ref, marked: new Date().toISOString() };
    console.log(`#${n} ${pounds(p.minor)} from "${p.payer}" marked ${status}`);
  }
  writeJson(PAY_STATE, state);
}

async function paymentsApply(spec) {
  const dry = spec.includes('--dry-run');
  spec = spec.filter(a => a !== '--dry-run');
  const state = readJson(PAY_STATE, { handled: {} });
  const learned = readJson(PAYERS, {});
  const items = (spec.join(' ').match(/\d+(=[^\s]+?)?(?=,\d+(=|,|$)|\s|$)/g) || []);
  if (!items.length) throw new Error('Nothing to apply, e.g. payments apply 1,3 or 2=mon:15:20.00');

  // Work out every write first, then check the cells, then write.
  const plan = [];
  for (const it of items) {
    const [nStr, override] = it.split('=');
    const p = state.pending?.find(x => x.n === Number(nStr));
    if (!p) throw new Error(`#${nStr} isn't in the last listing; run payments again`);
    if (state.handled[p.uid]) throw new Error(`#${nStr} already handled`);
    const allocs = override
      ? override.split(',').map(a => { const [day, row, amt] = a.split(':'); return { day, row: Number(row), minor: Math.round(Number(amt) * 100) }; })
      : p.suggested;
    if (!allocs) throw new Error(`#${nStr} has no suggestion; give it as ${nStr}=mon:<row>:<amount>`);
    if (allocs.some(a => !['mon', 'fri'].includes(a.day) || !a.row || !(a.minor > 0))) throw new Error(`#${nStr}: bad allocation "${override}"`);
    if (allocs.reduce((s, a) => s + a.minor, 0) !== p.minor) throw new Error(`#${nStr}: allocations don't add up to ${pounds(p.minor)}`);
    plan.push({ p, allocs });
  }

  // Friday money into John's account: debit John's Friday row by the same amount.
  const johnRow = plan.some(x => x.allocs.some(a => a.day === 'fri')) ? await johnFriRow() : null;
  const contra = ({ allocs }) => allocs.filter(a => a.day === 'fri' && a.row !== johnRow)
    .map(a => ({ day: 'fri', row: johnRow, minor: -a.minor }));

  const target = {};
  for (const day of new Set(plan.flatMap(x => x.allocs.map(a => a.day)))) {
    const s = (await sessionColumns(day))[0];
    target[day] = { ...s, letter: colIdx2Letter(s.col + 1) };   // Collected is the column after Played
  }
  // Sum per cell, read current values, refuse formulas.
  const cells = new Map();
  plan.forEach(x => [...x.allocs, ...contra(x)].forEach(a => {
    const key = `${a.day}:${a.row}`;
    cells.set(key, (cells.get(key) || 0) + a.minor);
  }));
  const updates = { mon: [], fri: [] };
  for (const [key, add] of cells) {
    const [day, row] = key.split(':');
    const range = `Credit!${target[day].letter}${row}`;
    const cur = await gFetch(`https://sheets.googleapis.com/v4/spreadsheets/${CONFIG[day].spreadsheetId}/values/${range}?valueRenderOption=FORMULA`);
    const v = cur.values?.[0]?.[0];
    if (typeof v === 'string' && v.startsWith('=')) throw new Error(`${day} ${range} holds a formula; not writing`);
    const before = Number(v || 0);
    const after = Math.round(before * 100 + add) / 100;
    updates[day].push({ range, values: [[after]] });
    console.log(`${day === 'mon' ? 'Mon' : 'Fri'} ${target[day].date} row ${row}: ${signedPounds(Math.round(before * 100))} ${add < 0 ? '-' : '+'} ${pounds(Math.abs(add))} = ${signedPounds(Math.round(after * 100))}`);
  }
  if (dry) { console.log('Dry run: nothing written.'); return; }
  for (const day of ['mon', 'fri']) {
    if (!updates[day].length) continue;
    await gFetch(`https://sheets.googleapis.com/v4/spreadsheets/${CONFIG[day].spreadsheetId}/values:batchUpdate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data: updates[day] }),
    });
  }
  plan.forEach(({ p, allocs }) => {
    state.handled[p.uid] = { status: 'applied', at: p.at, minor: p.minor, payer: p.payer, ref: p.ref, allocs, marked: new Date().toISOString() };
    allocs.forEach(a => { learned[normName(p.payer)] = { ...learned[normName(p.payer)], [a.day]: a.row }; });
  });
  state.lastChecked = new Date().toISOString();
  writeJson(PAY_STATE, state);
  writeJson(PAYERS, learned);
  console.log(`Applied ${plan.length} payment(s).`);
}

// `payments notify` sends the normal credit email for each day, rebuilt from the
// sheet, to just the players whose payments were applied after that day's last
// group credit email. Lists only, unless --send. Addresses come from
// players.<day>.json; the name there must match the sheet's name for that row.
async function lastGroupEmail(mode) {
  const { groupEmail, emailSubject } = CONFIG[mode];
  const q = encodeURIComponent(`in:sent to:${groupEmail} subject:"${emailSubject}"`);
  const l = await gFetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${q}&maxResults=5`);
  let latest = null;
  for (const { id } of l.messages || []) {
    const m = await gFetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=Subject`);
    const subj = m.payload?.headers?.find(h => h.name === 'Subject')?.value || '';
    if (subj.trim().toLowerCase() !== emailSubject) continue;   // not PREVIEW / updated
    const at = new Date(Number(m.internalDate));
    if (!latest || at > latest) latest = at;
  }
  return latest;
}

async function paymentsNotify(args) {
  const send = args.includes('--send');
  const state = readJson(PAY_STATE, { handled: {} });
  let any = false;
  const sent = [];
  for (const day of ['mon', 'fri']) {
    const since = await lastGroupEmail(day);
    const items = Object.entries(state.handled).filter(([, h]) => h.status === 'applied'
      && !h.notified?.[day] && h.allocs?.some(a => a.day === day)
      && (!since || new Date(h.marked) > since));
    if (!items.length) continue;
    any = true;

    const sheet = new Map((await sheetPlayers(day)).map(p => [p.row, p.name]));
    const book = new Map(loadPlayers(day).map(p => [p.row, p]));
    const johnRow = day === 'fri' ? await johnFriRow() : 12;
    const to = new Map(), missing = [];
    for (const [, h] of items) for (const a of h.allocs.filter(a => a.day === day && a.row !== johnRow)) {
      const name = sheet.get(a.row) || `row ${a.row}`;
      const p = book.get(a.row);
      const email = p && normName(p.name) === normName(name.replace(/\s*\([^)]*\)\s*$/, ''))
        ? p.aliases.find(x => x.includes('@')) : null;
      const line = `${name} (row ${a.row}): ${pounds(a.minor)} from "${h.payer}" on ${fmtTime(new Date(h.at))}`;
      if (email) to.set(email, [...(to.get(email) || []), line]); else missing.push(line);
    }

    await readHeaders(day);
    const sess = await readSessions(day);
    buildEmail(day);
    console.log(`\n${day === 'mon' ? 'Mon' : 'Fri'} credit (${sess.date1} / ${sess.date2}), payments applied since the group email of ${since ? fmtTime(since) : '(none found)'}:`);
    for (const [email, lines] of to) lines.forEach(l => console.log(`  ${l}  -> ${email}`));
    missing.forEach(l => console.log(`  ${l}  -> NO EMAIL in players.${day}.json; not sent`));
    if (!send || !to.size) continue;

    const html = loadState()[day].emailHtml;
    const { emailSubject } = CONFIG[day];
    const raw = [
      `To: ${CONFIG.previewEmail}`,
      `Bcc: ${[...to.keys()].join(', ')}`,
      `Subject: ${emailSubject} (updated)`,
      'Content-Type: text/html; charset=UTF-8',
      '',
      html,
    ].join('\r\n');
    const result = await gFetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw: base64Encode(raw) }),
    });
    console.log(`  Sent "${emailSubject} (updated)" to ${CONFIG.previewEmail}, Bcc ${to.size} payer(s) — Message ID: ${result.id}`);
    const now = new Date().toISOString();
    items.forEach(([uid]) => { state.handled[uid].notified = { ...state.handled[uid].notified, [day]: now }; });
    sent.push(day);
  }
  if (!any) console.log('No applied payments since the last group credit emails; nothing to send.');
  else if (!send) console.log('\nNothing sent. To send: node footy-credit.mjs mon payments notify --send');
  if (sent.length) writeJson(PAY_STATE, state);
}

const [,, mode, command, ...args] = process.argv;

// Mode-less commands handled first.
if (mode === 'authorize') {
  await authorize();
  process.exit(0);
}
if (mode === 'refresh-token') {
  await refreshToken();
  process.exit(0);
}
if (mode === 'update-page') {
  await updatePage();
  process.exit(0);
}

if (!mode || !command) {
  console.log('Usage: node footy-credit.mjs <fri|mon> <command> [args...]');
  console.log('       node footy-credit.mjs authorize');
  console.log('       node footy-credit.mjs refresh-token');
  console.log('       node footy-credit.mjs update-page');
  console.log('\nCommands: refresh-token, update-page, get-players, search-emails,');
  console.log('          get-thread <id>, read-headers, copy-columns, clear-week,');
  console.log('          write-played <r:v,...>, hide-old, read-sessions,');
  console.log('          build-email, send-preview, send-email, run-all <r:v,...>,');
  console.log('          pick [--cutoff "YYYY-MM-DD HH:MM"] [--no-save], pick-report (mon only)');
  console.log('          payments [--days N] [--all] | payments apply <n,...|n=day:row:amount> [--dry-run] | payments ignore <n,...> | payments notify [--send]');
  process.exit(1);
}

if (!['fri', 'mon'].includes(mode)) {
  console.error(`Unknown mode "${mode}". Use "fri" or "mon".`);
  process.exit(1);
}

try {
  switch (command) {
    case 'refresh-token': await refreshToken(); break;
    case 'get-players': await getPlayers(mode); break;
    case 'search-emails': await searchEmails(mode); break;
    case 'get-thread': await getThread(args[0]); break;
    case 'read-headers': await readHeaders(mode); break;
    case 'copy-columns': await copyColumns(mode); break;
    case 'clear-week': await clearWeek(mode); break;
    case 'write-played': await writePlayed(mode, args[0].split(',')); break;
    case 'hide-old': await hideOld(mode); break;
    case 'read-sessions': await readSessions(mode); break;
    case 'build-email': buildEmail(mode); break;
    case 'send-preview': await sendPreview(mode); break;
    case 'send-email': await sendEmail(mode); break;
    case 'run-all': await runAll(mode, args[0].split(',')); break;
    case 'pick': await pick(mode, args); break;
    case 'pick-report': pickReport(mode); break;
    case 'payments': await payments(args); break;
    default: console.error(`Unknown command: ${command}`); process.exit(1);
  }
} catch (e) {
  console.error('Error:', e.message);
  process.exit(1);
}
