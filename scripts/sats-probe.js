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
  // Expected (from app, unverified live): { items: [ { contents: [ {title, location, zonedStartDateTime, ...} ] } ], currentPage }
  const items = Array.isArray(json.items) ? json.items : (Array.isArray(json) ? json : []);
  const out = [];
  for (const item of items) {
    const contents = Array.isArray(item.contents) ? item.contents : [item];
    for (const c of contents) {
      const dateStr = c.zonedStartDateTime || c.startDateTime || c.startTime || c.start;
      const date = dateStr ? new Date(dateStr) : null;
      if (date && !Number.isNaN(date.getTime())) {
        out.push({
          date,
          title: c.title || c.name,
          location: typeof c.location === 'string' ? c.location : (c.location && c.location.name),
        });
      }
    }
  }
  return out.sort((a, b) => a.date - b.date);
}

async function runHistory(client, opts) {
  const since = opts.since ? new Date(opts.since) : new Date('2026-12-25T00:00:00');
  const ids = client._segmentCandidates ? client._segmentCandidates() : [];
  const idList = ids.length ? ids : [''];

  const pathTemplates = [
    (id) => `/completed-workouts/workout-history?memberId=${encodeURIComponent(id)}&page=0`,
    (id) => `/v2/completed-workouts/${encodeURIComponent(id)}/workout-history?page=0`,
    (id) => `/completed-workouts/${encodeURIComponent(id)}/workout-history?page=0`,
    (id) => `/social/v2/completed-workouts/${encodeURIComponent(id)}/workout-history?page=0`,
    (id) => `/workout-history?memberId=${encodeURIComponent(id)}&page=0`,
    (id) => `/v2/${encodeURIComponent(id)}/workout-history?page=0`,
    () => '/completed-workouts/workout-history?page=0',
    () => '/workout-history?page=0',
  ];

  console.log(`Probing completed-workout history endpoints (since ${since.toISOString().slice(0, 10)})...\n`);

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
        const filtered = allItems.filter((it) => it.date >= since);
        console.log(`    ${allItems.length} item(s) total, ${filtered.length} on/after ${since.toISOString().slice(0, 10)}:\n`);
        for (const it of filtered) {
          console.log(`      ${it.date.toISOString().slice(0, 16).replace('T', ' ')}  ${it.title || '(untitled)'}  @ ${it.location || '?'}`);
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

async function runSchedule(client, opts) {
  const day = opts.date || '2026-12-25';
  const clubQuery = String(opts.club || 'Alvik').toLowerCase();
  const body = { filters: emptyFilters(), day, pagination: { page: 0, pageSize: 200 } };

  const candidates = [
    { method: 'POST', path: '/v2/group-exercise-search', body },
    { method: 'POST', path: '/v2/group-exercise-search/day', body },
    { method: 'POST', path: '/v2/group-exercise-search-for-day', body },
    { method: 'POST', path: '/booking/v3/gx/search', body },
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
      const results = Array.isArray(json.results) ? json.results : (Array.isArray(json) ? json : []);
      const matches = results.filter((r) => String(r.clubName || '').toLowerCase().includes(clubQuery));
      console.log(`    ${results.length} class(es) returned, ${matches.length} at a club matching "${clubQuery}":\n`);
      for (const r of matches.sort((a, b) => String(a.startTime).localeCompare(String(b.startTime)))) {
        console.log(`      ${r.startTime}  ${r.name}  (${r.durationInMinutes} min)  ${r.instructorName || ''}  @ ${r.clubName}`);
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
  parseArgs, flattenHistory, emptyFilters, runHistory, runSchedule,
};
