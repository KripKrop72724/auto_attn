// Runs relay/Code.gs the way Google does, with fake Google services and a fake clock.
// No packages needed:  node deploy/server-guard/tests/test-relay.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = name => readFileSync(new URL(`../relay/${name}`, import.meta.url), 'utf8');
const CODE = read('Code.gs');
const MANIFEST = JSON.parse(read('appsscript.json'));
const script = new vm.Script(`'use strict';\n${CODE}`, { filename: 'Code.gs', lineOffset: -1 });

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const DASHBOARD = 'https://attendancedevices.slichealth.com/api/public/v1/status';
const GATEWAY = 'https://autoattn.slichealth.com/health/ready';
const RUN_LIMIT_S = 360;
const WHOLE = '[ADD server] The whole server looks down';
const DOWN = '[ADD server] ADD cannot be reached from outside';
const SILENT = '[ADD server] The guard on the server has gone silent';
const BACK = '[ADD server] ADD is back';
const REPORTS = '[ADD server] The guard on the server is reporting again';
const GOOD = 'No problem found. Memory 55% used. Last good ADD backup 9 hours ago.';

// The ids that the guard uses, see guard-core.ps1.
const ABOUT_ADD = ['docker_engine', 'docker_repair', 'add_api', 'add_web', 'add_containers'];
const NOT_ABOUT_ADD = ['memory_warn', 'memory_critical', 'disk_c', 'dialysis_task', 'dialysis_quiet', 'backup_age', 'user_session'];

/** Pakistan time in, milliseconds out. */
const at = text => Date.parse(`${text}+05:00`);
const iso = ms => new Date(ms + 5 * HOUR).toISOString().slice(0, 19) + '+05:00';

class World {
  constructor({ start = '2026-12-22T10:00:00', recipients = 'owner@example.com, helper@example.org' } = {}) {
    this.now = at(start);
    this.props = new Map(recipients === null ? [] : [['RECIPIENTS', recipients]]);
    this.sites = { [DASHBOARD]: 'ok', [GATEWAY]: 'ok' };
    this.quota = 1e9;
    this.mailWorks = true;
    this.lock = null;
    this.triggers = [];
    this.mails = [];
    this.fetches = [];
    this.sleeps = [];
    this.logs = [];
    this.runs = [];
    this.faults = [];
    this.events = [];
    this.read = 0;
  }

  // ---- Time ----

  /** Time passes. What is due meanwhile happens too, but waits while the lock is taken. */
  pass(ms) {
    const end = this.now + ms;
    while (this.lock === null) {
      const next = this.events.filter(event => event.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.events.splice(this.events.indexOf(next), 1);
      this.now = Math.max(this.now, next.at);
      next.act();
    }
    this.now = Math.max(this.now, end);
  }

  /** The 5-minute trigger runs, and the guard sends a heartbeat between the runs. */
  live(minutes, { beats = true, beatAt = 2.2 } = {}) {
    const start = this.now;
    for (let m = 0; m < minutes; m += 5) {
      this.events.push({ at: start + m * MINUTE, act: () => this.run('watch') });
      if (beats) this.events.push({ at: start + (m + beatAt) * MINUTE, act: () => this.beat() });
    }
    this.pass(minutes * MINUTE);
  }

  // ---- Calls into Code.gs. Every run starts with fresh global variables, as at Google. ----

  run(name, argument) {
    const run = { name, start: this.now, seconds: 0, killed: false };
    const context = vm.createContext(this.google(run));
    script.runInContext(context);
    let result, error;
    try {
      result = context[name](argument);
    } catch (problem) {
      error = problem;
    }
    if (this.lock === run) {
      if (!run.killed) this.faults.push(`${name} did not release the lock`);
      this.lock = null;
    }
    this.runs.push(run);
    if (error && !run.killed) throw error;
    return result;
  }

  post(message) {
    const contents = typeof message === 'string' ? message : JSON.stringify(message);
    const out = this.run('doPost', {
      contentLength: Buffer.byteLength(contents),
      parameter: {},
      postData: { contents, length: Buffer.byteLength(contents), name: 'postData', type: 'application/json' }
    });
    assert.equal(out.mime, 'application/json');
    return JSON.parse(out.text);
  }

  message(kind, id, more = {}) {
    return { v: 1, kind, id, subject: `${id} ${kind}`, body: `About ${id}.`, host: 'WIN-TEST', time: iso(this.now), ...more };
  }

  say(kind, id, more) {
    const reply = this.post(this.message(kind, id, more));
    assert.deepEqual(reply, { ok: true });
  }

  beat(more) {
    this.say('heartbeat', 'heartbeat', { subject: 'Server guard is working', body: GOOD, ...more });
  }

  bothSites(how) {
    this.sites = { [DASHBOARD]: how, [GATEWAY]: how };
  }

  /** Emails since the last call. */
  news() {
    const fresh = this.mails.slice(this.read);
    this.read = this.mails.length;
    return fresh;
  }

  subjects() {
    return this.news().map(mail => mail.subject);
  }

  state() {
    return JSON.parse(this.props.get('STATE'));
  }

  triggerMinutes(since = 0) {
    // Google also counts about a second to start a run.
    return this.runs.filter(run => run.name === 'watch' && run.start >= since)
      .reduce((sum, run) => sum + run.seconds + 1, 0) / 60;
  }

  // ---- The fake Google ----

  google(run) {
    const world = this;
    /** The run takes time, until Google cuts it off. After that nothing works for it any more. */
    const wait = seconds => {
      const left = RUN_LIMIT_S - run.seconds;
      if (seconds >= left) run.killed = true;
      run.seconds += Math.min(seconds, left);
      world.pass(Math.min(seconds, left) * SECOND);
      if (run.killed) throw new Error('Exceeded maximum execution time');
    };
    const service = (seconds, work) => (...args) => {
      wait(seconds);
      return work(...args);
    };
    const mustHaveLock = what => {
      if (world.lock !== run) world.faults.push(`${what} without the lock`);
    };

    return {
      Date: class extends Date {
        constructor(...args) {
          if (args.length) super(...args);
          else super(world.now);
        }
        static now() { return world.now; }
      },
      Logger: { log: text => { world.logs.push(text); } },
      Utilities: {
        sleep: ms => {
          if (world.lock === run) world.faults.push('slept with the lock');
          world.sleeps.push(ms);
          wait(ms / SECOND);
        }
      },
      LockService: {
        getScriptLock: () => ({
          tryLock: service(0.05, ms => {
            if (world.lock && world.lock !== run) {
              wait(ms / SECOND);
              return false;
            }
            world.lock = run;
            return true;
          }),
          releaseLock: () => { if (world.lock === run) world.lock = null; }
        })
      },
      PropertiesService: {
        getScriptProperties: () => ({
          getProperty: service(0.05, key => (world.props.has(key) ? world.props.get(key) : null)),
          setProperty: service(0.1, (key, value) => {
            mustHaveLock(`${key} was written`);
            assert.equal(typeof value, 'string');
            const size = Buffer.byteLength(value);
            if (size > 9000) {
              world.faults.push(`${key} has ${size} bytes`);
              throw new Error('Argument too large: value');
            }
            world.props.set(key, value);
            const total = [...world.props].reduce((sum, [k, v]) => sum + k.length + Buffer.byteLength(v), 0);
            if (total > 500_000) world.faults.push(`all properties together have ${total} bytes`);
          }),
          deleteProperty: service(0.1, key => {
            mustHaveLock(`${key} was deleted`);
            world.props.delete(key);
          })
        })
      },
      MailApp: {
        getRemainingDailyQuota: service(0.1, () => world.quota),
        sendEmail: service(0.5, (mail, ...rest) => {
          mustHaveLock('an email was sent');
          if (!world.mailWorks) throw new Error('Service error: Mail');
          const to = mail.to.split(',');
          if (to.length > world.quota) throw new Error('Service invoked too many times for one day: email.');
          assert.equal(rest.length, 0);
          assert.deepEqual(Object.keys(mail).sort(), ['body', 'name', 'subject', 'to'], 'plain text only');
          assert.match(mail.subject, /^\[ADD server\] \S[^\n]*$/);
          assert.ok(mail.subject.length <= 250, 'Google refuses longer subjects');
          assert.ok(mail.body.length > 0 && Buffer.byteLength(mail.body) < 200_000);
          world.quota -= to.length;
          world.mails.push({ ...mail, at: world.now, by: run.name });
        })
      },
      UrlFetchApp: {
        fetch: (url, options) => {
          if (world.lock === run) world.faults.push('a site was asked with the lock');
          assert.equal(options.muteHttpExceptions, true);
          assert.equal(options.followRedirects, false);
          assert.ok(options.timeoutSeconds > 5 && options.timeoutSeconds <= 30);
          world.fetches.push({ url, at: world.now });
          let how = world.sites[url];
          assert.ok(how, `unexpected address ${url}`);
          if (typeof how === 'function') how = how();
          const ignored = /^hang (\d+) s$/.exec(how);      // as if Google knew no timeoutSeconds
          const answer = (code, text) => ({ getResponseCode: () => code, getContentText: () => text });
          const good = url === DASHBOARD ? '{"total":1,"devices":[{"name":"Swat"}]}' : '{"ok":true}';
          if (how === 'hang' || ignored) {
            wait(ignored ? Number(ignored[1]) : options.timeoutSeconds);
            throw new Error(`Timeout: ${url}`);
          }
          switch (how) {
            case 'ok': wait(1.2); return answer(200, good);
            case 'slow': wait(20); return answer(200, good);
            case 'refused': wait(0.3); throw new Error(`Address unavailable: ${url}`);
            case 'dns': wait(0.3); throw new Error(`DNS error: ${url}`);
            case 'certificate': wait(0.3); throw new Error(`SSL Error ${url}`);
            case 'web page': wait(0.5); return answer(200, '<html>Sign in</html>');
            case 'no list': wait(0.5); return answer(200, '{"detail":"none"}');
            default: wait(0.5); return answer(how, 'error');
          }
        }
      },
      ScriptApp: {
        WeekDay: { MONDAY: 'MONDAY' },
        getProjectTriggers: () => world.triggers.slice(),
        deleteTrigger: trigger => { world.triggers.splice(world.triggers.indexOf(trigger), 1); },
        newTrigger: handler => {
          const trigger = { handler, plan: {}, getHandlerFunction: () => handler };
          const builder = {};
          for (const name of ['everyMinutes', 'onWeekDay', 'atHour', 'nearMinute', 'inTimezone']) {
            builder[name] = value => { trigger.plan[name] = value; return builder; };
          }
          builder.create = () => { world.triggers.push(trigger); return trigger; };
          return { timeBased: () => builder };
        }
      },
      ContentService: {
        MimeType: { JSON: 'application/json' },
        createTextOutput: text => ({
          text, mime: 'text/plain',
          setMimeType(mime) { this.mime = mime; return this; }
        })
      }
    };
  }
}

/** A test in its own world. Whatever the test checks, the rules of the fake Google must hold too. */
function scenario(name, options, work) {
  if (typeof options === 'function') [options, work] = [{}, options];
  test(name, () => {
    const world = new World(options);
    work(world);
    assert.deepEqual(world.faults, []);
  });
}

// ---- Files ---------------------------------------------------------------------------------------

test('the manifest asks for no more than it needs', () => {
  assert.equal(MANIFEST.timeZone, 'Asia/Karachi');
  assert.equal(MANIFEST.runtimeVersion, 'V8');
  assert.deepEqual(MANIFEST.webapp, { executeAs: 'USER_DEPLOYING', access: 'ANYONE_ANONYMOUS' });
  assert.deepEqual([...MANIFEST.oauthScopes].sort(), [
    'https://www.googleapis.com/auth/script.external_request',
    'https://www.googleapis.com/auth/script.scriptapp',
    'https://www.googleapis.com/auth/script.send_mail'
  ]);
  // Any other Google service would need another scope.
  const used = [...new Set(CODE.match(/\b[A-Z]\w*(App|Service)\b(?=\.)/g))].sort();
  assert.deepEqual(used, ['ContentService', 'LockService', 'MailApp', 'PropertiesService', 'ScriptApp', 'UrlFetchApp']);
});

test('the files hold no email address, web app address or syntax that Google may not know', () => {
  for (const text of [CODE, JSON.stringify(MANIFEST)]) {
    assert.doesNotMatch(text, /[\w.+-]+@[\w-]+\.\w+/);
    assert.doesNotMatch(text, /script\.google\.com\/macros/);
  }
  assert.doesNotMatch(CODE, /\?\.|\?\?|\bconsole\b|\bsetTimeout\b|\bTextEncoder\b|\bBuffer\b/);
  assert.match(CODE, /^[\x00-\x7F]*$/, 'ASCII only');
  // Only these can be run from Google's editor; the others end in an underscore, which hides them.
  const open = [...CODE.matchAll(/^function (\w+)\(/gm)].map(match => match[1]).filter(name => !name.endsWith('_'));
  assert.deepEqual(open.sort(), ['doGet', 'doPost', 'setup', 'status', 'watch', 'weekly']);
});

// ---- Messages from the guard -------------------------------------------------------------------

scenario('doGet says ok and nothing else', world => {
  world.beat();
  assert.equal(world.run('doGet', { parameter: { a: '1' } }).text, 'ok');
  assert.equal(world.run('doGet').text, 'ok');
});

scenario('a heartbeat is stored and sends no email', world => {
  world.beat({ body: 'Memory 52 %.\r\nBackup fine.' });
  assert.deepEqual(world.mails, []);
  assert.equal(world.state().beat.at, world.state().sign);
  assert.equal(world.state().beat.time, '2026-12-22T10:00:00+05:00');
  assert.equal(world.state().beat.text, 'Memory 52 %.\nBackup fine.');
});

for (const kind of ['alert', 'recovery', 'test']) {
  scenario(`a message of kind ${kind} becomes one plain text email to everyone`, world => {
    world.say(kind, 'docker_engine', { subject: 'Docker\nstopped', body: 'Since 10:00.\n<b>Nothing</b> to do.\u0007' });
    assert.equal(world.mails.length, 1);
    const [mail] = world.mails;
    assert.equal(mail.to, 'owner@example.com,helper@example.org');
    assert.equal(mail.subject, '[ADD server] Docker stopped');
    assert.equal(mail.body, 'Since 10:00.\n<b>Nothing</b> to do.\n\n'
      + 'Sent by the guard on WIN-TEST at 10:00 on 22 Dec 2026 (Pakistan time).');
  });
}

scenario('a subject that has the prefix already keeps one, and a late message says so', world => {
  world.say('alert', 'memory_warn', { subject: '[ADD server] Memory is nearly full', time: '2026-12-22T00:05:00.1234567+05:00' });
  assert.equal(world.mails[0].subject, '[ADD server] Memory is nearly full');
  assert.match(world.mails[0].body, / at 00:05 on 22 Dec 2026 \(Pakistan time\)\.\nIt could only be delivered at 10:00 on 22 Dec 2026\./);
});

scenario('what is not a proper message is refused without an email', world => {
  const good = world.message('alert', 'memory_warn');
  const refused = {
    'empty message': '',
    'not JSON': '{"v":1,',
    'unknown version': JSON.stringify({ ...good, v: 2 }),
    'unknown kind': JSON.stringify({ ...good, kind: 'reboot' }),
    'body is not plain text': JSON.stringify({ ...good, body: { html: '<b>x</b>' } }),
    'subject is not plain text': JSON.stringify({ ...good, subject: ['a'] }),
    'nothing to send': JSON.stringify({ ...good, subject: ' ', body: '\n' }),
    'message too big': JSON.stringify({ ...good, body: 'x'.repeat(10 * 1024) })
  };
  for (const [error, contents] of Object.entries(refused)) {
    assert.deepEqual(world.post(contents), { ok: false, error });
  }
  for (const odd of ['null', '5', '"alert"', '[]', '{}', 'true', JSON.stringify({ ...good, kind: ['alert'] })]) {
    assert.equal(world.post(odd).ok, false, odd);
  }
  for (const event of [undefined, null, {}, { postData: null }, { postData: {} }, { postData: { contents: 5 } }]) {
    assert.deepEqual(JSON.parse(world.run('doPost', event).text), { ok: false, error: 'empty message' });
  }
  assert.deepEqual(world.mails, []);
  assert.equal(world.props.size, 1, 'nothing was stored');
});

scenario('the size limit counts bytes', world => {
  const room = 10 * 1024 - Buffer.byteLength(JSON.stringify(world.message('alert', 'a', { body: '' })));
  assert.equal(world.post(world.message('alert', 'a', { body: 'x'.repeat(room) })).ok, true);
  assert.equal(world.post(world.message('alert', 'b', { body: 'x'.repeat(room + 1) })).error, 'message too big');
  assert.equal(world.post(world.message('alert', 'c', { body: '\u20ac'.repeat(room / 2) })).error, 'message too big');
});

scenario('a message that the guard sends again is emailed once', world => {
  const first = world.message('alert', 'docker_engine');
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(world.post(first), { ok: true });
    world.pass(MINUTE);
  }
  assert.equal(world.subjects().length, 1);
  world.post({ ...first, kind: 'recovery' });
  world.post({ ...first, id: 'memory_warn' });
  world.post({ ...first, time: iso(world.now) });
  assert.equal(world.subjects().length, 3, 'another kind, id or time is another message');
  // The queue of the guard after a long internet outage: many others in between.
  for (let i = 0; i < 40; i++) world.post(world.message('test', `t${i}`));
  world.news();
  world.post(first);
  assert.deepEqual(world.subjects(), []);
});

scenario('doPost never throws, and the guard may try again', world => {
  const google = world.google;
  world.google = function (run) {
    const fakes = google.call(this, run);
    fakes.PropertiesService = { getScriptProperties: () => { throw new Error('Service error: PropertiesService'); } };
    return fakes;
  };
  const message = world.message('alert', 'docker_engine');
  assert.deepEqual(world.post(message), { ok: false, error: 'internal error' });
  world.google = google;
  world.lock = { name: 'another run' };
  assert.deepEqual(world.post(message), { ok: false, error: 'busy, try again' });
  world.lock = null;
  assert.deepEqual(world.post(message), { ok: true });
  assert.equal(world.mails.length, 1);
});

scenario('without RECIPIENTS the guard keeps its message', { recipients: null }, world => {
  assert.deepEqual(world.post(world.message('alert', 'docker_engine')), { ok: false, error: 'RECIPIENTS is not set' });
  world.beat();
});

// ---- Looking from outside ----------------------------------------------------------------------

scenario('a healthy ADD is asked once per address and nobody is told anything', world => {
  world.live(60);
  assert.equal(world.fetches.length, 24);
  assert.deepEqual(world.mails, []);
});

scenario('a site that fails is asked again 15 seconds later, and that may save the run', world => {
  let calls = 0;
  world.sites[GATEWAY] = () => (++calls % 2 ? 'refused' : 'ok');
  world.live(30);
  assert.deepEqual(world.mails, []);
  const asked = world.fetches.slice(0, 3);
  assert.deepEqual(asked.map(fetch => fetch.url), [DASHBOARD, GATEWAY, GATEWAY]);
  const gap = asked[2].at - asked[1].at;
  assert.ok(gap >= 15 * SECOND && gap <= 17 * SECOND, `${gap}`);
});

scenario('one bad run is not an outage', world => {
  world.live(5);
  world.bothSites('refused');
  world.live(5);
  world.bothSites('ok');
  world.live(5);
  world.bothSites('refused');
  world.live(5);
  world.bothSites('ok');
  world.live(30);
  assert.deepEqual(world.mails, []);
});

scenario('an outage: one email after two bad runs, reminders after 3 hours and every 6, one when it is back', world => {
  world.live(10);
  world.bothSites('refused');
  world.live(5);
  assert.deepEqual(world.subjects(), []);
  world.live(5);
  const [first, ...more] = world.news();
  assert.equal(more.length, 0);
  assert.equal(first.subject, DOWN);
  assert.match(first.body, /^The attendance dashboard \(ADD\) has not been reachable from outside since about 10:10 on 22 Dec 2026\./);
  assert.match(first.body, /Dashboard \(attendancedevices\.slichealth\.com\): does not answer/);
  assert.match(first.body, /Guard on the server: works, last report at 10:12 on 22 Dec 2026/);
  assert.match(first.body, /The last report of the guard said: No problem found\./);
  assert.match(first.body, /What is being done: ADD is checked again every few minutes/);
  assert.match(first.body, /What you need to do: Ask the network team to check the internet line and the firewall now\./);

  const told = first.at;
  world.live(23 * 60 + 40);
  const reminders = world.news();
  assert.deepEqual(reminders.map(mail => mail.subject), Array(4).fill(`[ADD server] Reminder: ${DOWN.slice(13)}`));
  [3, 9, 15, 21].forEach((hours, i) => {
    const late = reminders[i].at - told - hours * HOUR;
    assert.ok(late >= 0 && late <= 11 * MINUTE, `reminder ${i} is ${late / MINUTE} minutes late`);
  });
  assert.match(reminders[0].body, /^This problem is still there\. It started 3 hours \d+ minutes? ago\./);

  world.bothSites('ok');
  world.live(120);
  const [back, ...rest] = world.news();
  assert.equal(rest.length, 0);
  assert.equal(back.subject, BACK);
  assert.match(back.body, /^The attendance dashboard \(ADD\) can be reached from outside again\.\nIt could not be reached for about 23 hours 50 minutes, from 10:10 on 22 Dec 2026 to 10:00 on 23 Dec 2026\./);
  assert.match(back.body, /\n\nNothing to do\.$/);
});

const WRONG_ANSWERS = {
  'refused': 'does not answer',
  'hang': 'does not answer',
  'dns': 'its internet name was not found',
  'certificate': 'its security certificate was refused, it may have expired',
  302: 'answers with an error (code 302)',
  403: 'answers with an error (code 403)',
  503: 'answers with an error (code 503)'
};
for (const [how, words] of Object.entries(WRONG_ANSWERS)) {
  for (const url of [DASHBOARD, GATEWAY]) {
    scenario(`${new URL(url).host}, ${how}: "${words}"`, world => {
      world.live(5);
      world.sites[url] = Number(how) || how;
      world.live(10);
      const [mail, ...more] = world.news();
      assert.equal(more.length, 0);
      assert.equal(mail.subject, '[ADD server] Part of ADD cannot be reached from outside');
      const lines = mail.body.split('\n').filter(line => line.startsWith('- '));
      const bad = lines.filter(line => line.includes(new URL(url).host));
      assert.ok(bad[0].endsWith(`: ${words}`), bad[0]);
      assert.equal(lines.filter(line => line.endsWith(': works')).length, 1);
      // An error page proves that the internet line works.
      assert.equal(mail.body.includes('network team'), !words.startsWith('answers'));
      assert.equal(mail.body.includes('check the security certificate now'), how === 'certificate');
      world.sites[url] = 'ok';
      world.live(10);
      assert.deepEqual(world.subjects(), [BACK]);
    });
  }
}

scenario('the dashboard must give the device list, not just any page', world => {
  world.live(5);
  for (const how of ['web page', 'no list']) {
    world.sites[DASHBOARD] = how;
    world.live(10);
    assert.match(world.news()[0].body, /answers, but without the device list/);
    world.sites[DASHBOARD] = 'ok';
    world.live(10);
    assert.deepEqual(world.subjects(), [BACK]);
  }
});

scenario('the network team is only asked when the guard finds nothing wrong on the server', world => {
  world.live(10);
  world.bothSites('refused');
  world.live(5);
  world.beat({ body: 'Problem: ADD, ADD web page. Memory 55% used.' });
  world.live(5, { beats: false });
  const [mail] = world.news();
  assert.equal(mail.subject, DOWN);
  assert.match(mail.body, /The last report of the guard said: Problem: ADD, ADD web page\./);
  assert.match(mail.body, /What you need to do: Ask the person who looks after the server to check it now\.$/);
  assert.doesNotMatch(mail.body, /network team/);
});

scenario('an ADD that never answered from outside may be closed to other countries', world => {
  world.bothSites('refused');
  world.live(10);
  assert.match(world.news()[0].body, /has never reached ADD\. If ADD works for you, ask the network team whether the firewall blocks/);
});

// ---- The guard goes silent -----------------------------------------------------------------------

scenario('a guard that never reported is not missed', world => {
  world.live(120, { beats: false });
  world.say('alert', 'memory_warn');
  world.news();
  world.live(120, { beats: false });
  assert.deepEqual(world.mails.slice(1), []);
});

scenario('a silent guard: one email after 15 minutes, a reminder, one when it is back', world => {
  world.live(30);
  const last = world.state().sign;
  world.live(60, { beats: false });
  const [mail, ...more] = world.news();
  assert.equal(more.length, 0);
  assert.equal(mail.subject, SILENT);
  assert.ok(mail.at - last >= 15 * MINUTE && mail.at - last <= 21 * MINUTE);
  assert.match(mail.body, /has not reported since 10:27 on 22 Dec 2026\./);
  assert.match(mail.body, /ADD still answers from outside, so the server is on\./);
  world.live(180, { beats: false });
  assert.deepEqual(world.subjects(), ['[ADD server] Reminder: The guard on the server has gone silent']);
  world.live(30);
  const [back, ...rest] = world.news();
  assert.equal(rest.length, 0);
  assert.equal(back.subject, REPORTS);
  assert.match(back.body, /It was silent for about 4 hours 5 minutes, from 10:27 on 22 Dec 2026 to 14:32 on 22 Dec 2026\./);
});

scenario('an alert is a sign of life too', world => {
  world.beat();
  for (let i = 0; i < 6; i++) {
    world.live(10, { beats: false });
    world.say('alert', `disk_${i}`);
  }
  assert.ok(world.mails.every(mail => mail.by === 'doPost'));
});

// Whatever the moment of death: heartbeats, runs and tries fall differently every time.
for (const how of ['hang', 'refused', 502]) {
  scenario(`a dead server (${how}) is one email that says so, not two`, () => {
    for (let second = 0; second < 300; second += 7) {
      for (const beatAt of [0.1, 2.2, 4.9]) {
        const world = new World();
        world.live(20, { beatAt });
        const death = world.now + second * SECOND;
        world.sites = Object.fromEntries([DASHBOARD, GATEWAY].map(url => [url, () => (world.now < death ? 'ok' : how)]));
        const start = world.now;
        for (let m = 0; m < 90; m += 5) {
          world.events.push({ at: start + m * MINUTE, act: () => world.run('watch') });
          world.events.push({ at: start + (m + beatAt) * MINUTE, act: () => { if (world.now < death) world.beat(); } });
        }
        world.pass(90 * MINUTE);
        const [mail, ...more] = world.news();
        const moment = `died after ${second} s, heartbeat at ${beatAt}`;
        assert.equal(more.length, 0, moment);
        assert.equal(mail.subject, WHOLE, moment);
        assert.ok(mail.at - death <= 21 * MINUTE, `${moment}: told after ${(mail.at - death) / MINUTE} minutes`);
        assert.match(mail.body, /^Nothing on the server has answered since about /);
        assert.match(mail.body, /The server may be off or its internet may be down\./);
        assert.match(mail.body, /check now that the server \(WIN-TEST\) is on and that its internet works\./);

        world.bothSites('ok');
        world.live(60, { beatAt });
        assert.deepEqual(world.subjects(), [BACK], moment);
        assert.deepEqual(world.faults, []);
      }
    }
  });
}

scenario('the server comes back in two steps', world => {
  world.live(10);
  world.bothSites('hang');
  world.live(40, { beats: false });
  assert.deepEqual(world.subjects(), [WHOLE]);
  world.live(60);
  assert.deepEqual(world.subjects(), [], 'the guard is back but ADD is not: no news yet');
  world.bothSites('ok');
  world.live(60);
  const [back, ...more] = world.news();
  assert.equal(more.length, 0);
  assert.equal(back.subject, BACK);
  assert.match(back.body, /Guard on the server: works/);
});

scenario('ADD comes back but the guard does not', world => {
  world.live(10);
  world.bothSites('refused');
  world.live(40, { beats: false });
  assert.deepEqual(world.subjects(), [WHOLE]);
  world.bothSites('ok');
  world.live(15, { beats: false });
  assert.deepEqual(world.subjects(), ['[ADD server] ADD is back, but the guard on the server is silent']);
  world.live(180, { beats: false });
  assert.deepEqual(world.subjects(), ['[ADD server] Reminder: The guard on the server has gone silent']);
  world.live(10);
  assert.deepEqual(world.subjects(), [REPORTS]);
});

scenario('first ADD goes down, much later the guard goes silent too', world => {
  world.live(10);
  world.bothSites('refused');
  world.live(40);
  assert.deepEqual(world.subjects(), [DOWN]);
  world.live(40, { beats: false });
  assert.deepEqual(world.subjects(), [WHOLE]);
});

scenario('first the guard goes silent, much later ADD goes down too', world => {
  world.live(10);
  world.live(40, { beats: false });
  assert.deepEqual(world.subjects(), [SILENT]);
  world.bothSites('refused');
  world.live(20, { beats: false });
  assert.deepEqual(world.subjects(), [WHOLE]);
});

scenario('an outage that ends before its cause was clear is still told, once', world => {
  world.live(20, { beatAt: 0.1 });
  world.bothSites('refused');
  world.live(10, { beats: false });
  assert.deepEqual(world.subjects(), []);
  world.bothSites('ok');
  world.live(60);
  const [mail, ...more] = world.news();
  assert.equal(more.length, 0);
  assert.equal(mail.subject, BACK);
  assert.match(mail.body, /It could not be reached for about 10 minutes, from /);
});

// ---- The guard has reported it already -----------------------------------------------------------

test('the guard sends what the relay expects', () => {
  const guard = ['guard.ps1', 'guard-core.ps1'].map(name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')).join('\n');
  for (const id of [...ABOUT_ADD, ...NOT_ABOUT_ADD.filter(name => !name.startsWith('disk_'))]) {
    assert.ok(guard.includes(`'${id}'`), `the guard knows no ${id}`);
  }
  assert.ok(guard.includes("'disk_' + "));
  assert.match(guard, /v\s+= 1\b/);
  for (const kind of ['heartbeat', 'alert', 'recovery', 'test']) assert.ok(guard.includes(`New-GuardMessage '${kind}'`), kind);
  // The advice in the emails depends on these words of the heartbeat.
  assert.ok(guard.includes("'Problem: {0}.'") && guard.includes("'No problem found.'"));
});

for (const id of ABOUT_ADD) {
  scenario(`no second email for what the guard reported as ${id}`, world => {
    world.live(10);
    world.say('alert', id);
    world.news();
    world.bothSites('refused');
    world.live(20);
    assert.deepEqual(world.subjects(), []);
    // The alert that a person must repair Docker ends with the good news about Docker.
    world.say('recovery', id === 'docker_repair' ? 'docker_engine' : id);
    world.news();
    world.live(5);
    world.bothSites('ok');
    world.live(60);
    assert.deepEqual(world.subjects(), [], 'ADD needs a few minutes to start after the repair');
    // That is over now, so the next outage is a new one.
    world.bothSites('refused');
    world.live(10);
    assert.deepEqual(world.subjects(), [DOWN]);
  });
}

for (const id of NOT_ABOUT_ADD) {
  scenario(`an alert about ${id} does not hide that ADD is down`, world => {
    world.live(10);
    world.say('alert', id);
    world.news();
    world.bothSites('refused');
    world.live(10);
    assert.deepEqual(world.subjects(), [DOWN]);
  });
}

scenario('when the repair does not help, the outage is told 30 minutes after the guard did', world => {
  world.live(10);
  world.say('alert', 'docker_engine');
  const reported = world.now;
  world.news();
  world.bothSites('refused');
  world.live(60);
  const [mail, ...more] = world.news();
  assert.equal(more.length, 0);
  assert.equal(mail.subject, DOWN);
  assert.ok(mail.at - reported > 30 * MINUTE && mail.at - reported <= 36 * MINUTE);
  assert.match(mail.body, /What is being done: The guard on the server reported a problem at 10:10 on 22 Dec 2026 and repairs what it can\./);
  assert.match(mail.body, /What you need to do: Ask the person who looks after the server to check it now\./);
  // The guard sends reminders of its own: no double ones.
  world.live(5 * 60 / 2);
  world.say('alert', 'docker_engine');
  world.news();
  world.live(180);
  assert.deepEqual(world.subjects(), []);
});

scenario('what the guard calls repaired but nobody can reach is told 10 minutes later', world => {
  world.live(10);
  world.say('alert', 'docker_engine');
  world.bothSites('refused');
  world.live(10);
  world.say('recovery', 'docker_engine', { subject: 'Docker is running again, ADD is still starting' });
  const repaired = world.now;
  world.news();
  world.live(30);
  const [mail, ...more] = world.news();
  assert.equal(more.length, 0);
  assert.equal(mail.subject, DOWN);
  assert.ok(mail.at - repaired >= 10 * MINUTE && mail.at - repaired <= 16 * MINUTE);
  assert.doesNotMatch(mail.body, /reported a problem/);
});

scenario('an alert that the guard forgot is over when it is not repeated', world => {
  world.live(10);
  world.say('alert', 'add_api');
  world.live(8 * 60);
  world.news();
  world.bothSites('refused');
  world.live(10);
  const [mail] = world.news();
  assert.equal(mail.subject, DOWN);
  assert.doesNotMatch(mail.body, /reported a problem/);
});

scenario('the guard reports a problem and then the whole server dies', world => {
  world.live(10);
  world.say('alert', 'docker_engine');
  world.news();
  world.bothSites('hang');
  world.live(60, { beats: false });
  assert.deepEqual(world.subjects(), [WHOLE]);
});

// ---- Limits --------------------------------------------------------------------------------------

scenario('40 emails a day per recipient count, but the first about a new outage always goes out', world => {
  world.say('alert', 'memory_warn');
  for (let i = 0; i < 30; i++) {
    world.pass(MINUTE);
    world.say('alert', 'memory_warn', { subject: `Memory again ${i}` });
  }
  assert.equal(world.news().length, 20, '20 emails to 2 people');
  assert.equal(world.state().held.length, 11);

  world.say('alert', 'dialysis_task');
  assert.deepEqual(world.subjects(), ['[ADD server] dialysis_task alert'], 'a new outage from the guard');
  world.bothSites('refused');
  world.live(10);
  assert.deepEqual(world.subjects(), [DOWN], 'a new outage seen from outside');
  world.bothSites('ok');
  world.say('recovery', 'dialysis_task');
  world.live(10);
  assert.deepEqual(world.subjects(), [], 'the rest waits');
  world.say('alert', 'dialysis_task');
  assert.deepEqual(world.subjects(), [], 'people were told minutes ago that this is down');
  world.live(190);
  world.say('recovery', 'dialysis_task');
  world.say('alert', 'dialysis_task');
  assert.deepEqual(world.subjects(), ['[ADD server] dialysis_task alert'], 'after 3 hours it is a new outage');

  world.live(12 * 60);
  const late = world.news();
  assert.equal(late.length, 1, 'one email the next day, not a second flood');
  assert.ok(late[0].at >= at('2026-12-23T00:00:00') && late[0].at < at('2026-12-23T00:10:00'));
  assert.equal(late[0].subject, '[ADD server] 15 earlier messages, sent late');
  for (const text of ['Memory again 19', 'Memory again 29', 'dialysis_task recovery', 'ADD is back']) {
    assert.ok(late[0].body.includes(text), text);
  }
  assert.ok(![...world.props.keys()].some(key => key.startsWith('HELD_')));
});

scenario('an outage that comes and goes all day cannot use up what Google allows', world => {
  const start = world.now;
  world.quota = 100;
  for (let i = 0; i < 40; i++) {
    world.bothSites('refused');
    world.live(10);
    world.bothSites('ok');
    world.live(10);
  }
  assert.ok(world.now - start < 14 * HOUR);
  const people = 2 * world.news().length;
  assert.ok(people >= 40 && people <= 50, `${people} emails`);
  world.say('alert', 'dialysis_task');
  assert.equal(world.subjects().length, 1);
});

scenario('a reminder that may not go out today comes tomorrow with fresh facts', world => {
  for (let i = 0; i < 25; i++) world.say('alert', 'memory_warn', { time: iso(world.now + i * SECOND) });
  world.bothSites('refused');
  world.live(13 * 60);
  world.news();
  world.live(70);
  const reminder = world.news().find(mail => mail.subject.includes('Reminder'));
  assert.ok(reminder.at >= at('2026-12-23T00:00:00') && reminder.at < at('2026-12-23T00:20:00'));
  assert.match(reminder.body, /^This problem is still there\. It started 14 hours( \d+ minutes?)? ago\./);
});

for (const trouble of ['Google allows no more', 'the mail service fails']) {
  scenario(`nothing is lost when ${trouble}`, world => {
    const broken = on => {
      if (trouble === 'the mail service fails') world.mailWorks = !on;
      else world.quota = on ? 1 : 1000;
    };
    broken(true);
    world.live(10);
    world.say('alert', 'docker_engine', { body: 'Docker stopped at 10:09.' });
    world.live(10);
    assert.deepEqual(world.mails, []);
    broken(false);
    world.live(10);
    const [mail, ...more] = world.news();
    assert.equal(more.length, 0);
    assert.equal(mail.subject, '[ADD server] docker_engine alert');
    assert.match(mail.body, /^This email is late\. It was written at 10:10 on 22 Dec 2026, when .*\n\nDocker stopped at 10:09\./);

    broken(true);
    world.bothSites('refused');
    world.live(60);
    world.bothSites('ok');
    world.live(20);
    broken(false);
    world.live(10);
    const [both, ...others] = world.news();
    assert.equal(others.length, 0);
    assert.ok(both.body.indexOf('ADD cannot be reached') < both.body.indexOf('ADD is back'));
  });
}

scenario('a first email that failed does not then wait for the daily limit', world => {
  for (let i = 0; i < 25; i++) world.say('alert', 'memory_warn', { time: iso(world.now + i * SECOND) });
  world.news();
  world.mailWorks = false;
  world.say('alert', 'docker_engine');
  world.mailWorks = true;
  world.live(5);
  const [mail] = world.news();
  assert.match(mail.body, /docker_engine alert/);
});

scenario('the biggest messages fit into what Google stores', world => {
  const nasty = ['"', '\\', '"\n', '\u20ac', '\ud83d\ude00', '\ud83d', 'x'];
  world.quota = 0;
  for (let i = 0; i < 90; i++) {
    const long = nasty[i % nasty.length].repeat(3000);
    const more = { id: `${i}${'"'.repeat(80)}`, subject: long.slice(0, 700), host: long.slice(0, 700), time: `${i}${'9'.repeat(80)}` };
    for (const kind of ['heartbeat', 'alert', 'recovery', 'test']) {
      let body = long;
      while (Buffer.byteLength(JSON.stringify(world.message(kind, '', { ...more, body }))) > 10 * 1024) body = body.slice(0, -100);
      world.say(kind, '', { ...more, body });
    }
    world.run('watch');
  }
  assert.equal(world.state().held.length, 40);
  world.quota = 1000;
  world.live(5);
  const [mail] = world.news();
  assert.match(mail.subject, /40 earlier messages, sent late/);
  assert.match(mail.body, /230 older messages were dropped/);
  assert.ok([...world.props.keys()].every(key => ['RECIPIENTS', 'STATE', 'SEEN'].includes(key)));
});

scenario('damaged storage does not stop the watch', world => {
  world.props.set('STATE', '{"site":');
  world.props.set('SEEN', 'x');
  world.live(10);
  world.say('alert', 'memory_warn');
  assert.equal(world.mails.length, 1);
});

// ---- Run time ------------------------------------------------------------------------------------

const DAYS = {
  'a normal day': ['ok', 35],
  'both sites hang': ['hang', 60],
  'both hang and Google gives up after a minute': ['hang 60 s', 60],
  'both hang until Google stops the run': ['hang 400 s', 60],
  'both are very slow but work': ['slow', 60]
};
for (const [name, [how, limit]] of Object.entries(DAYS)) {
  scenario(`run time in 24 hours: ${name}`, world => {
    world.live(60);
    const start = world.now;
    world.news();
    world.bothSites(how);
    world.live(24 * 60);
    const minutes = world.triggerMinutes(start);
    assert.ok(minutes < limit, `${minutes.toFixed(1)} minutes`);
    const subjects = world.subjects();
    if (how === 'ok' || how === 'slow') {
      assert.deepEqual(subjects, []);
    } else {
      assert.equal(subjects[0], DOWN);
      assert.equal(subjects.length, 5, 'the first and 4 reminders');
    }
    world.bothSites('ok');
    world.live(8 * 60);
    assert.deepEqual(world.subjects(), how === 'ok' || how === 'slow' ? [] : [BACK]);
  });
}

scenario('run time in 24 hours: hanging that comes and goes', world => {
  let n = 0;
  world.sites[DASHBOARD] = world.sites[GATEWAY] = () => (Math.floor(n++ / 9) % 2 ? 'ok' : 'hang');
  world.live(24 * 60);
  assert.ok(world.triggerMinutes() < 60, `${world.triggerMinutes().toFixed(1)} minutes`);
});

scenario('during a known outage a site is tried once, and a hanging one is enough', world => {
  world.live(10);
  world.bothSites('hang');
  world.live(10);
  world.fetches = [];
  world.live(10);
  assert.equal(world.fetches.length, 2, 'one try in each of two runs');
  world.bothSites('refused');
  world.fetches = [];
  world.live(10);
  assert.equal(world.fetches.length, 4, 'quick answers cost nothing, so both are asked');
});

scenario('a run that Google cut off is a bad run', world => {
  world.live(10);
  world.bothSites('hang 400 s');
  world.run('watch');
  assert.equal(world.runs.at(-1).killed, true);
  assert.equal(world.state().site.bad, 0, 'nobody could count it yet');
  world.bothSites('refused');
  world.run('watch');
  assert.equal(world.state().site.bad, 2, 'the lost run and this one');
  world.live(10);
  assert.deepEqual(world.subjects(), [DOWN]);
});

scenario('a very slow run that ends after the next one began is counted once', world => {
  world.live(6 * 60);
  world.bothSites('hang 80 s');
  let outer = true;
  world.events.push({ at: world.now + 5 * MINUTE, act: () => { outer = false; world.bothSites('refused'); world.run('watch'); } });
  world.run('watch');
  assert.equal(outer, false);
  assert.deepEqual(world.runs.slice(-2).map(run => run.killed), [false, false]);
  assert.equal(world.state().site.bad, 2, 'one for each run');
  assert.equal(world.state().run, 0);
});

scenario('two runs at the same time do not disturb each other', world => {
  world.live(5);
  world.sites[DASHBOARD] = 'slow';
  let inside = 0;
  world.events.push({ at: world.now + 5 * SECOND, act: () => { inside = world.fetches.length; world.run('watch'); } });
  world.run('watch');
  assert.equal(inside, 3);
  assert.equal(world.fetches.length, 4, 'the second run asked nothing');
  assert.equal(world.state().run, 0);
});

scenario('messages from the guard get through while the sites are being asked', world => {
  world.live(5);
  world.bothSites('hang');
  const replies = [];
  for (const second of [5, 20, 60, 90]) {
    world.events.push({
      at: world.now + second * SECOND,
      act: () => replies.push(world.post(world.message(second === 60 ? 'alert' : 'heartbeat', 'memory_warn')))
    });
  }
  world.run('watch');
  assert.deepEqual(replies, Array(4).fill({ ok: true }));
  assert.equal(world.mails.length, 1);
  assert.equal(world.state().ids.length, 1, 'the watch did not overwrite what came in');
  assert.equal(world.state().site.bad, 1);
});

// ---- Set-up, weekly email, status ----------------------------------------------------------------

scenario('setup makes the two triggers and sends a test email, however often it runs', world => {
  const other = { getHandlerFunction: () => 'somethingElse' };
  world.triggers.push(other);
  for (let i = 1; i <= 3; i++) {
    world.run('setup');
    assert.deepEqual(world.triggers.map(trigger => trigger.getHandlerFunction()), ['somethingElse', 'watch', 'weekly']);
    assert.equal(world.triggers[0], other);
    assert.deepEqual(world.triggers[1].plan, { everyMinutes: 5 });
    assert.deepEqual(world.triggers[2].plan, { onWeekDay: 'MONDAY', atHour: 9, nearMinute: 0, inTimezone: 'Asia/Karachi' });
    const [mail, ...more] = world.news();
    assert.equal(more.length, 0);
    assert.equal(mail.subject, '[ADD server] Test: alert emails work');
    assert.match(mail.body, /Dashboard .*: works\n.*: works\n- Guard on the server: has never reported/);
    assert.doesNotMatch(mail.body, /firewall/);
  }
  assert.match(world.logs.join('\n'), /Test email sent to 2 address\(es\)\. Set-up is complete\./);
  assert.doesNotMatch(world.logs.join('\n'), /@/);
});

scenario('setup tells when Google cannot reach ADD', world => {
  world.bothSites('refused');
  world.run('setup');
  assert.match(world.mails[0].body, /has never reached ADD\. If ADD works for you, ask the network team/);
});

scenario('setup stops with a clear message before it changes anything', { recipients: null }, world => {
  assert.throws(() => world.run('setup'), /Add the script property RECIPIENTS first/);
  world.props.set('RECIPIENTS', ' , ');
  assert.throws(() => world.run('setup'), /Add the script property RECIPIENTS first/);
  world.props.set('RECIPIENTS', 'owner@example.com, helper@example');
  assert.throws(() => world.run('setup'), /not an email address: helper@example$/);
  world.props.set('RECIPIENTS', Array.from({ length: 11 }, (_, i) => `a${i}@example.com`).join());
  assert.throws(() => world.run('setup'), /at most 10/);
  assert.deepEqual(world.triggers, []);
  assert.deepEqual(world.mails, []);
});

scenario('setup fails loudly when the test email does', world => {
  world.mailWorks = false;
  assert.throws(() => world.run('setup'), /triggers are ready, but the test email was not sent: Error: Service error/);
  assert.equal(world.triggers.length, 2);
});

scenario('a typing mistake in RECIPIENTS does not stop the others', { recipients: 'owner@example.com;oops\n helper@example.org,owner@example.com' }, world => {
  world.say('alert', 'memory_warn');
  assert.equal(world.mails[0].to, 'owner@example.com,helper@example.org');
});

scenario('the weekly email says that everything is being watched', { start: '2026-12-14T09:00:00' }, world => {
  world.live(10);
  world.say('alert', 'memory_warn');
  world.live(5 * 24 * 60);
  world.say('alert', 'disk_c');
  world.say('recovery', 'disk_c');
  world.bothSites('refused');
  world.live(20);
  world.bothSites('ok');
  while (world.now < at('2026-12-21T09:15:00')) world.live(60);
  world.news();
  world.run('weekly');
  const [mail, ...more] = world.news();
  assert.equal(more.length, 0);
  assert.equal(mail.subject, '[ADD server] Weekly check: everything is being watched');
  assert.match(mail.body, /Guard on the server: works, last report at 09:\d\d on 21 Dec 2026/);
  assert.ok(mail.body.includes(`\n\nThe last report of the guard said: ${GOOD}\n\n`));
  assert.match(mail.body, /Alert emails in the last 7 days: 2\./, 'the disk and ADD, not the memory alert before');
  assert.match(mail.body, /\n\nNothing to do\.$/);
});

scenario('during an outage the weekly email points to the email about it', world => {
  world.live(10);
  world.bothSites('refused');
  world.live(10);
  world.news();
  world.run('weekly');
  const [mail] = world.news();
  assert.equal(mail.subject, '[ADD server] Weekly check: everything is being watched, and ADD is down now');
  assert.match(mail.body, /^Everything is being watched\.\nADD cannot be reached from outside right now\. You get a separate email/);
  assert.match(mail.body, /What you need to do: Follow the separate email about ADD\.$/);
  assert.doesNotMatch(mail.body, /Nothing to do/);
});

scenario('the weekly email does not claim what is not true', world => {
  const weekly = () => {
    world.news();
    world.run('weekly');
    const [mail] = world.news();
    assert.equal(mail.subject, '[ADD server] Weekly check: NOT everything is being watched');
    assert.match(mail.body, /What you need to do: Ask the person who looks after the server/);
    return mail.body;
  };
  assert.match(weekly(), /The guard on the server has never reported\. ADD has not been checked from outside yet\./);
  world.live(30);
  world.live(30, { beats: false });
  assert.match(weekly(), /The guard on the server has gone silent\./);
  for (let i = 0; i < 20; i++) {
    world.beat();
    world.pass(5 * MINUTE);
  }
  assert.match(weekly(), /The check from outside has stopped\. It last ran at 10:55 on 22 Dec 2026\./);
});

scenario('status only logs', world => {
  world.run('status');
  world.live(30);
  world.say('alert', 'memory_warn');
  world.news();
  const before = JSON.stringify([...world.props]);
  world.logs = [];
  world.run('status');
  assert.equal(JSON.stringify([...world.props]), before);
  assert.deepEqual(world.subjects(), []);
  const log = world.logs.join('\n');
  assert.match(log, /Recipients: 2\n/);
  assert.match(log, /Emails today: 2 of 40/);
  assert.match(log, /No problem found/);
  assert.doesNotMatch(log, /@/);
});

// ---- Anything can happen ---------------------------------------------------------------------------

/** '10:28 on 22 Dec 2026' in Pakistan, in milliseconds. */
const moment = text => Date.parse(`${text.split(' on ').reverse().join(' ')} UTC`) - 5 * HOUR;
const written = mail => {
  const late = /^This email is late\. It was written at (.*?), when/.exec(mail.body);
  return late ? moment(late[1]) : mail.at;
};

test('after any week, people know the truth', () => {
  for (let seed = 1; seed <= 60; seed++) {
    let x = seed * 2654435761 >>> 0;
    const random = n => { x = (x * 1664525 + 1013904223) >>> 0; return Math.floor(x / 2 ** 32 * n); };
    const pick = list => list[random(list.length)];
    const world = new World();
    world.live(30);
    for (let i = 0; i < 60; i++) {
      world.sites[DASHBOARD] = pick(['ok', 'ok', 'ok', 'hang', 'refused', 503, 'hang 400 s']);
      world.sites[GATEWAY] = random(3) ? world.sites[DASHBOARD] : pick(['ok', 'refused', 'slow']);
      world.mailWorks = random(8) > 0;
      if (!random(3)) world.say(pick(['alert', 'recovery', 'alert', 'test']), pick(['docker_engine', 'memory_warn', 'add_api']));
      world.live(5 * (1 + random(20)), { beats: random(3) > 0, beatAt: 0.2 + random(45) / 10 });
    }
    world.mailWorks = true;
    const calm = seed % 2;
    world.bothSites(calm ? 'ok' : 'refused');
    if (!calm) for (const id of ['docker_engine', 'add_api']) world.say('recovery', id);
    world.live(26 * 60, { beats: Boolean(calm) });

    // Late emails hold several messages; put everything back in the order in which it was written.
    const told = world.mails.flatMap(mail => (mail.body.includes('==========\n')
      ? mail.body.split('==========\n').slice(1).map(part => {
        const [when, subject] = part.split('\n');
        return { at: moment(when), subject };
      })
      : [{ at: written(mail), subject: mail.subject.replace('[ADD server] ', '') }]))
      .sort((a, b) => a.at - b.at).map(mail => mail.subject)
      .filter(subject => /ADD is back|cannot be reached|whole server|gone silent|reporting again/.test(subject));
    const last = told.at(-1) || 'ADD is back';
    if (calm) assert.match(last, /ADD is back$|reporting again/, `seed ${seed}`);
    else assert.match(last, /The whole server looks down/, `seed ${seed}`);

    assert.deepEqual(world.faults, [], `seed ${seed}`);
    for (let day = at('2026-12-22T00:00:00'); day < world.now; day += DAY) {
      const people = 2 * world.mails.filter(mail => mail.at >= day && mail.at < day + DAY).length;
      assert.ok(people <= 100, `seed ${seed}: ${people} emails in one day`);
      const minutes = world.runs.filter(run => run.name === 'watch' && run.start >= day && run.start < day + DAY)
        .reduce((sum, run) => sum + run.seconds + 1, 0) / 60;
      assert.ok(minutes < 65, `seed ${seed}: ${minutes.toFixed(1)} minutes of run time in one day`);
    }
  }
});
