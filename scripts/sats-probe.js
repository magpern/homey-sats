#!/usr/bin/env node
'use strict';

/*
 * Exploratory CLI, NOT part of the Homey app (see .homeyignore).
 *
 * Logs in with the same OAuth password grant the shipped app uses
 * (lib/SatsClient.js), then probes two "from app"/unverified features
 * described in docs/sats-api.md:
 *
 *   history   Your own completed-workout history (who/when you attended),
 *             filtered to one date onward.
 *   schedule  The public group-exercise schedule for one club on one day
 *             (the class-search feature used when booking).
 *
 * Neither endpoint's exact path/request body has been observed live, so this
 * tries several candidates and reports the HTTP status of each. The first
 * one that answers 2xx is assumed correct for the rest of that run.
 *
 * Secrets: your password is read into memory only for the login call and is
 * never logged, printed or written to disk. A successful raw response is
 * saved under captures/ (git- and Homey-ignored) so you can inspect the real
 * shape once without re-running live requests; never share that file, it
 * contains your access token and personal data.
 *
 * Usage:
 *   node scripts/sats-probe.js history  [--since 2026-12-25] [--market se]
 *   node scripts/sats-probe.js schedule [--date 2026-12-25] [--club Alvik] [--market se]
 *
 * Credentials: set SATS_USERNAME / SATS_PASSWORD in your own shell session
 * (never commit them), or you will be prompted (password input is hidden).
 */

const path = require('path');
const fs = require('fs');
const readline = require('readline');

const { SatsClient } = require(path.join(__dirname, '..', 'lib', 'SatsClient'));

// ---------------------------------------------------------------------------
// Small CLI helpers
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const [, , cmd, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        opts[key] = next;
        i += 1;
      } else {
        opts[key] = true;
      }
    }
  }
  return { cmd, opts };
}

function prompt(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

/** Like prompt(), but doesn't echo what's typed. Falls back to a visible prompt if stdin isn't a terminal. */
function hiddenPrompt(question) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      resolve(prompt(question));
      return;
    }
    process.stdout.write(question);
    let input = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (char) => {
      if (char === '\n' || char === '\r' || char === '\u0004') {
        stdin.setRawMode(false);
        stdin.removeListener('data', onData);
        stdin.pause();
        process.stdout.write('\n');
        resolve(input);
        return;
      }
      if (char === '\u0003') { // Ctrl+C
        process.stdout.write('\n');
        process.exit(130);
      }
      if (char === '\u007f' || char === '\b') {
        input = input.slice(0, -1);
        return;
      }
      input += char;
    };
    stdin.on('data', onData);
  });
}

async function getCredentials() {
  const username = process.env.SATS_USERNAME || (await prompt('SATS member id or e-mail: '));
  const password = process.env.SATS_PASSWORD || (await hiddenPrompt('SATS password (hidden): '));
  return { username, password };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

function saveCapture(name, data) {
  const dir = path.join(__dirname, '..', 'captures');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  return file;
}

// ---------------------------------------------------------------------------
// Raw requests against the member API, reusing the logged-in client's token
// ---------------------------------------------------------------------------

async function rawGet(client, pathAndQuery) {
  const url = `${client.config.apiBase}${pathAndQuery}`;
  const token = await client.ensureAccessToken();
  return client.transport(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'User-Agent': client.config.userAgent,
    },
  });
}

async function rawPost(client, pathAndQuery, bodyObj) {
  const url = `${client.config.apiBase}${pathAndQuery}`;
  const token = await client.ensureAccessToken();
  return client.transport(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': client.config.userAgent,
    },
    body: JSON.stringify(bodyObj),
  });
}

// ---------------------------------------------------------------------------
// Command: history — the member's own completed-workout history
// docs/sats-api.md, "Workout history (past attended classes)"
// ---------------------------------------------------------------------------

function flattenHistory(json) {
  // CONFIRMED live (docs/sats-api.md, S10): { items: [ { type, contents: {...} } ],
  // currentPage, pageSize, numberOfPages }, where contents is a single object
  // { id, title, location, startDateTime, zonedStartDateTime:{timeZone,dateTime}, ... }.
  // `contents` may also be an array in some item types; handle both, and a bare item.
  const items = Array.isArray(json.items) ? json.items : (Array.isArray(json) ? json : []);
  const out = [];
  for (const item of items) {
    let contents;
    if (Array.isArray(item.contents)) contents = item.contents;
    else if (item.contents && typeof item.contents === 'object') contents = [item.contents];
    else contents = [item];
    for (const c of contents) {
      const zoned = c.zonedStartDateTime;
      const dateStr = (zoned && typeof zoned === 'object' ? zoned.dateTime : zoned)
        || c.startDateTime || c.startTime || c.start;
      const date = dateStr ? new Date(dateStr) : null;
      if (date && !Number.isNaN(date.getTime())) {
        // durationInMinutes/duration/endDateTime are not in the DTO found by static
        // analysis (docs/sats-api.md, "Workout history") — kept here in case the
        // live response carries more fields than the client's model declares.
        const durationMinutes = c.durationInMinutes != null
          ? c.durationInMinutes
          : (c.duration != null ? c.duration : null);
        out.push({
          date,
          title: c.title || c.name,
          location: typeof c.location === 'string' ? c.location : (c.location && c.location.name),
          durationMinutes,
          endDateTime: c.endDateTime || c.zonedEndDateTime || null,
        });
      }
    }
  }
  return out.sort((a, b) => a.date - b.date);
}

async function runHistory(client, opts) {
  let since;
  let until;
  if (opts.date) {
    since = new Date(`${opts.date}T00:00:00`);
    until = new Date(`${opts.date}T23:59:59.999`);
  } else {
    since = opts.since ? new Date(opts.since) : new Date('2026-12-25T00:00:00');
    until = opts.until ? new Date(opts.until) : null;
  }
  const clubQuery = opts.club ? String(opts.club).toLowerCase() : null;
  const ids = client._segmentCandidates ? client._segmentCandidates() : [];
  const idList = ids.length ? ids : [''];

  const pathTemplates = [
    // CONFIRMED live (docs/sats-api.md, S10): the real history list. {id} is the
    // login member id (the value typed at login), not the numeric externalId.
    // _segmentCandidates() includes memberId/sub, so one of these hits it.
    (id) => `/profile/${encodeURIComponent(id)}/completed-activities?page=0&pageSize=20`,
    // Older static-analysis guesses (all 404 live) kept for the record:
    (id) => `/completed-workouts/workout-history?memberId=${encodeURIComponent(id)}&page=0`,
    (id) => `/v2/completed-workouts/${encodeURIComponent(id)}/workout-history?page=0`,
    (id) => `/completed-workouts/${encodeURIComponent(id)}/workout-history?page=0`,
    (id) => `/social/v2/completed-workouts/${encodeURIComponent(id)}/workout-history?page=0`,
    (id) => `/workout-history?memberId=${encodeURIComponent(id)}&page=0`,
    (id) => `/v2/${encodeURIComponent(id)}/workout-history?page=0`,
    () => '/completed-workouts/workout-history?page=0',
    () => '/workout-history?page=0',
    // Added after confirming /booking/v3/gx/search is live: try siblings under the same base.
    () => '/booking/v3/gx/history?page=0',
    () => '/booking/v3/gx/completed?page=0',
    (id) => `/booking/v3/gx/history?memberId=${encodeURIComponent(id)}&page=0`,
    () => '/v2/completed-workouts?page=0',
    () => '/completed-workouts?page=0',
  ];

  // Describe the range from what was asked (opts.date/since/until), not by reformatting
  // the local Date objects through toISOString() — that converts to UTC and can print
  // the day before/after what was requested depending on the machine's time zone.
  const rangeDesc = opts.date
    ? `on ${opts.date}`
    : (opts.until ? `between ${opts.since || since.toDateString()} and ${opts.until}` : `since ${opts.since || since.toDateString()}`);
  console.log(`Probing completed-workout history endpoints (${rangeDesc}${clubQuery ? `, club matching "${clubQuery}"` : ''})...\n`);

  for (const id of idList) {
    for (const tmpl of pathTemplates) {
      const p = tmpl(id);
      const maskedPath = id ? p.replace(id, '<memberId>') : p;
      let res;
      try {
        res = await rawGet(client, p);
      } catch (err) {
        console.log(`  ${maskedPath.padEnd(70)} -> ERROR ${err.code || err.message}`);
        continue;
      }
      console.log(`  ${maskedPath.padEnd(70)} -> HTTP ${res.status}`);
      if (res.status >= 200 && res.status < 300) {
        const json = safeJson(res.text);
        if (!json) {
          console.log('    (not JSON)');
          continue;
        }
        const file = saveCapture('workout-history', json);
        console.log(`    Saved raw response to ${file} (contains personal data — don't share it)`);
        const allItems = flattenHistory(json);
        let filtered = allItems.filter((it) => it.date >= since && (!until || it.date <= until));
        if (clubQuery) filtered = filtered.filter((it) => String(it.location || '').toLowerCase().includes(clubQuery));
        console.log(`    ${allItems.length} item(s) total, ${filtered.length} matching:\n`);
        for (const it of filtered) {
          const dur = it.durationMinutes != null ? `${it.durationMinutes} min` : '(duration not in this field set — check the raw capture)';
          console.log(`      ${it.date.toISOString().slice(0, 16).replace('T', ' ')}  ${it.title || '(untitled)'}  ${dur}  @ ${it.location || '?'}`);
        }
        return;
      }
    }
  }
  console.log('\nNo candidate endpoint returned 2xx. The real path is still unknown.');
  console.log('Next step: capture real app traffic from the phone (see "How to verify" in docs/sats-api.md).');
}

// ---------------------------------------------------------------------------
// Command: schedule — public class schedule for one club/day
// docs/sats-api.md, "Other paths seen in the app" / class-search DTOs
// ---------------------------------------------------------------------------

function emptyFilters() {
  return {
    clubs: [],
    classes: [],
    categories: [],
    timeOfDay: [],
    instructors: [],
    intensity: [],
    duration: [],
    isChildCareOpen: false,
    suitableForBeginners: false,
  };
}

// Confirmed live 2027-01-01: POST /booking/v3/gx/search returns 200 with a
// body { currentFilters, results: { "<yyyy-mm-dd>": { results: [...], pagination } }, quickFilters }.
// The server caps each date bucket at pageSize=20 regardless of the requested
// pagination, and ignores a `day` in the past: it always returns a rolling
// window starting *today*, not the requested date. Kept here as a fallback
// and for the record; other candidates below are still unverified.
const CONFIRMED_SEARCH_PATH = '/booking/v3/gx/search';

/**
 * GET /booking/v3/gx/filters (from app, S4) and return [{id, displayName}] club entries.
 * Expected shape (from app, docs/sats-api.md): FilterOverviewDto { clubs: ClubFiltersDto, ... }
 * where ClubFiltersDto { highlightedClubs, denmark, finland, norway, sweden }, each a
 * ClubFilterSectionDto { title, items: [ClubFilterDto{id, displayName, isFavorite}] }.
 * Falls back to a looser scan if the live shape doesn't match exactly.
 */
async function findClubs(client) {
  let res;
  try {
    res = await rawGet(client, '/booking/v3/gx/filters');
  } catch (err) {
    return null;
  }
  if (res.status < 200 || res.status >= 300) return null;
  const json = safeJson(res.text);
  if (!json) return null;
  saveCapture('gx-filters', json);

  const sectionItems = (section) => (section && Array.isArray(section.items) ? section.items : []);
  const clubsDto = json.clubs || json; // top-level may already be ClubFiltersDto
  const fromKnownShape = ['highlightedClubs', 'denmark', 'finland', 'norway', 'sweden']
    .flatMap((k) => sectionItems(clubsDto[k]));
  if (fromKnownShape.length) {
    return fromKnownShape.map((x) => ({ id: x.id, displayName: x.displayName || x.name }));
  }

  // Fallback: scan for any array of club-like objects anywhere one level deep.
  const found = [];
  const visit = (node, depth) => {
    if (!node || depth > 3) return;
    if (Array.isArray(node)) {
      if (node.length && node[0] && typeof node[0] === 'object' && 'id' in node[0] && ('displayName' in node[0] || 'name' in node[0])) {
        found.push(...node);
      } else {
        node.forEach((n) => visit(n, depth + 1));
      }
    } else if (typeof node === 'object') {
      Object.values(node).forEach((v) => visit(v, depth + 1));
    }
  };
  visit(json, 0);
  if (!found.length) return null;
  return found.map((x) => ({ id: x.id, displayName: x.displayName || x.name }));
}

/** Flattens the live, confirmed shape { results: { "<date>": { results: [...] } } }, and falls back to a flat array. */
function flattenSchedule(json) {
  if (json && json.results && !Array.isArray(json.results) && typeof json.results === 'object') {
    const out = [];
    for (const [day, bucket] of Object.entries(json.results)) {
      for (const r of (bucket && Array.isArray(bucket.results) ? bucket.results : [])) out.push({ day, ...r });
    }
    return out;
  }
  if (Array.isArray(json && json.results)) return json.results;
  if (Array.isArray(json)) return json;
  return [];
}

function startTimeOf(r) {
  if (r.startTime && typeof r.startTime === 'object') return r.startTime.dateTime || '';
  return String(r.startTime || '');
}

async function runSchedule(client, opts) {
  const day = opts.date || '2026-12-25';
  const clubQuery = String(opts.club || 'Alvik').toLowerCase();

  console.log(`Looking up club ids matching "${clubQuery}" (GET /booking/v3/gx/filters)...`);
  const clubs = await findClubs(client);
  const matchedClubs = (clubs || []).filter((c) => String(c.displayName || '').toLowerCase().includes(clubQuery));
  if (clubs) console.log(`  ${clubs.length} club(s) returned, ${matchedClubs.length} matched "${clubQuery}".`);
  else console.log('  Club filter list not found (shape unverified) — will filter by clubName after fetching instead.');
  console.log('');

  const filters = { ...emptyFilters(), clubs: matchedClubs.map((c) => c.id) };
  const body = { filters, day, pagination: { page: 0, pageSize: 200 } };

  const candidates = [
    { method: 'POST', path: CONFIRMED_SEARCH_PATH, body },
    { method: 'POST', path: '/v2/group-exercise-search', body },
    { method: 'POST', path: '/v2/group-exercise-search/day', body },
    { method: 'POST', path: '/v2/group-exercise-search-for-day', body },
    { method: 'GET', path: `/v2/group-exercise-search?day=${encodeURIComponent(day)}` },
  ];

  console.log(`Probing class-search endpoints for ${day}, club matching "${clubQuery}"...\n`);

  for (const c of candidates) {
    let res;
    try {
      res = c.method === 'GET' ? await rawGet(client, c.path) : await rawPost(client, c.path, c.body);
    } catch (err) {
      console.log(`  ${c.method} ${c.path.padEnd(35)} -> ERROR ${err.code || err.message}`);
      continue;
    }
    console.log(`  ${c.method} ${c.path.padEnd(35)} -> HTTP ${res.status}`);
    if (res.status >= 200 && res.status < 300) {
      const json = safeJson(res.text);
      if (!json) {
        console.log('    (not JSON)');
        continue;
      }
      const file = saveCapture('class-search', json);
      console.log(`    Saved raw response to ${file}`);
      const results = flattenSchedule(json);
      const returnedDays = [...new Set(results.map((r) => r.day).filter(Boolean))].sort();
      if (returnedDays.length && !returnedDays.includes(day)) {
        console.log(`    NOTE: asked for ${day}, but the server returned ${returnedDays[0]}..${returnedDays[returnedDays.length - 1]} instead.`);
        console.log('    This looks like a forward-looking booking search that ignores a day in the past (from app, now observed live) —');
        console.log('    it may not be possible to get a historical schedule through this endpoint at all.');
      }
      const matches = results.filter((r) => String(r.clubName || '').toLowerCase().includes(clubQuery));
      console.log(`    ${results.length} class(es) returned, ${matches.length} at a club matching "${clubQuery}":\n`);
      for (const r of matches.sort((a, b) => startTimeOf(a).localeCompare(startTimeOf(b)))) {
        console.log(`      ${startTimeOf(r)}  ${r.name}  (${r.durationInMinutes} min)  ${r.instructorName || ''}  @ ${r.clubName}`);
      }
      return;
    }
  }
  console.log('\nNo candidate endpoint returned 2xx. The real path/body for class search is still unknown.');
  console.log('Next step: capture real app traffic from the phone while browsing classes for that day (see docs/sats-api.md).');
}

// ---------------------------------------------------------------------------

function usage() {
  console.log('Usage:');
  console.log('  node scripts/sats-probe.js history  [--since 2026-12-25] [--market se]');
  console.log('  node scripts/sats-probe.js schedule [--date 2026-12-25] [--club Alvik] [--market se]');
  console.log('');
  console.log('Credentials: set SATS_USERNAME / SATS_PASSWORD in your own shell, or you will be prompted.');
}

async function main() {
  const { cmd, opts } = parseArgs(process.argv);
  if (cmd !== 'history' && cmd !== 'schedule') {
    usage();
    process.exit(cmd ? 1 : 0);
  }

  const { username, password } = await getCredentials();
  const client = new SatsClient({ market: opts.market || 'se' });
  console.log('Logging in...');
  await client.login(username, password);
  console.log('Logged in.\n');

  if (cmd === 'history') await runHistory(client, opts);
  else await runSchedule(client, opts);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  parseArgs, flattenHistory, emptyFilters, runHistory, runSchedule, flattenSchedule, findClubs,
};
