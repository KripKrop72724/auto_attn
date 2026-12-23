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
const RUN_LIMIT_S = 360;
const SILENT = '[ADD server] The server has gone silent';
const REMINDER = '[ADD server] Reminder: the server has gone silent';
const REPORTS = '[ADD server] The server is reporting again';
const GOOD = 'No problem found. Memory 55% used. Last good ADD backup 9 hours ago.';

/** What the guard says about Docker under one id, from bad to worst. */
const [HANGS, ADD_DOWN, URGENT] = [
  ['Docker does not answer on the server, ADD still works', 'Nothing for now. You get a new message if ADD stops.'],
  ['ADD is down, the automatic repair has started', 'Nothing for now. You get a message when ADD works again, or if a person is needed.'],
  ['URGENT: ADD is down and a person is needed', 'Please act now.']
].map(([subject, todo]) => ({ subject, body: `What you need to do: ${todo}` }));

/** Pakistan time in, milliseconds out. */
const at = text => Date.parse(`${text}+05:00`);
const iso = ms => new Date(ms + 5 * HOUR).toISOString().slice(0, 19) + '+05:00';

class World {
  constructor({ start = '2026-12-22T10:00:00', recipients = 'owner@example.com, helper@example.org' } = {}) {
    this.now = at(start);
    this.props = new Map(recipients === null ? [] : [['RECIPIENTS', recipients]]);
    this.quota = 1e9;
    this.mailWorks = true;
    this.lock = null;
    this.triggers = [];
    this.mails = [];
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
    'https://www.googleapis.com/auth/script.scriptapp',
    'https://www.googleapis.com/auth/script.send_mail'
  ]);
  // Any other Google service would need another scope.
  const used = [...new Set(CODE.match(/\b[A-Z]\w*(App|Service)\b(?=\.)/g))].sort();
  assert.deepEqual(used, ['ContentService', 'LockService', 'MailApp', 'PropertiesService', 'ScriptApp']);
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

test('the guard sends what this script expects', () => {
  const guard = ['guard.ps1', 'guard-core.ps1'].map(name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')).join('\n');
  assert.match(guard, /v\s+= 1\b/);
  for (const kind of ['heartbeat', 'alert', 'recovery', 'test']) assert.ok(guard.includes(`New-GuardMessage '${kind}'`), kind);
  for (const id of ['docker_engine', 'docker_repair']) assert.ok(guard.includes(`'${id}'`), id);
  // The words that tell this script how bad an alert is.
  for (const text of ["'What you need to do: ' +", "'Nothing for now. ", "'ADD is down", "'URGENT: ADD is down"]) assert.ok(guard.includes(text), text);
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

scenario('a repair by hand is over when Docker is back', world => {
  world.say('alert', 'docker_repair');
  world.pass(MINUTE);
  world.say('recovery', 'docker_engine');
  const entry = world.state().ids.find(x => x.id === 'docker_repair');
  assert.ok(entry.r > entry.a);
});

// ---- The guard goes silent -----------------------------------------------------------------------

scenario('a guard that reports is never news', world => {
  world.live(24 * 60);
  assert.deepEqual(world.mails, []);
});

scenario('a guard that never reported is not missed', world => {
  world.live(120, { beats: false });
  world.say('alert', 'memory_warn');
  world.news();
  world.live(120, { beats: false });
  assert.deepEqual(world.mails.slice(1), []);
});

// Whatever the moment of death: heartbeats and runs fall differently every time.
scenario('a silent server is one email, 15 to 21 minutes later, and one when it is back', () => {
  for (const beatAt of [0.1, 1, 2.2, 3.7, 4.9]) {
    const world = new World();
    world.live(20, { beatAt });
    const last = world.state().sign;
    world.live(60, { beats: false });
    const [mail, ...more] = world.news();
    assert.equal(more.length, 0);
    assert.equal(mail.subject, SILENT);
    assert.ok(mail.at - last >= 15 * MINUTE && mail.at - last <= 21 * MINUTE, `${(mail.at - last) / MINUTE}`);
    assert.match(mail.body, /^The guard on the server \(WIN-TEST\) normally reports every 5 minutes\. It has not reported since 10:1\d on 22 Dec 2026\./);
    assert.match(mail.body, /The server may be off, its internet may be down, or only the guard has stopped\./);
    assert.ok(mail.body.includes(`\n\nThe last report of the guard said: ${GOOD}\n\n`), 'planned work or full memory would show here');
    assert.match(mail.body, /\n\nWhat is being done: Nothing can be repaired from outside\./);
    assert.match(mail.body, /\n\nWhat you need to do: Open ADD now: https:\/\/attendancedevices\.slichealth\.com\n- ADD opens: .*\n- ADD does not open: .*do not restart it without asking/);
    world.live(60, { beatAt });
    const [back, ...rest] = world.news();
    assert.equal(rest.length, 0);
    assert.equal(back.subject, REPORTS);
    assert.match(back.body, /^The guard on the server is reporting again\.\nIt was silent for about 1 hour \d+ minutes?, from 10:1\d on 22 Dec 2026 to about 11:2\d on 22 Dec 2026\./);
    assert.ok(back.body.includes(`\n\nThe last report of the guard said: ${GOOD}\n\n`));
    assert.match(back.body, /\n\nPlease wait a few minutes\. If something is still wrong, the guard sends you a separate email .* there is nothing to do\.$/);
    assert.deepEqual(world.faults, []);
  }
});

scenario('the good news does not quote a report from before the silence', world => {
  world.live(10);
  world.live(60, { beats: false });
  world.say('alert', 'boxes_online');
  world.news();
  world.run('watch');
  const [back] = world.news();
  assert.equal(back.subject, REPORTS);
  assert.doesNotMatch(back.body, /last report/);
});

scenario('two missed reports are not an outage', world => {
  for (let i = 0; i < 20; i++) {
    world.live(10, { beatAt: 0.1 });
    world.pass(4 * MINUTE);
  }
  assert.deepEqual(world.mails, []);
});

scenario('reminders come after 3 hours and then every 6 hours, however long it takes', world => {
  world.live(10);
  world.live(27 * 60, { beats: false });
  const [first, ...reminders] = world.news();
  assert.equal(first.subject, SILENT);
  assert.deepEqual(reminders.map(mail => mail.subject), Array(4).fill(REMINDER));
  [3, 9, 15, 21].forEach((hours, i) => {
    const late = reminders[i].at - first.at - hours * HOUR;
    assert.ok(late >= 0 && late <= 21 * MINUTE, `reminder ${i} is ${late / MINUTE} minutes late`);
  });
  assert.match(reminders[0].body, /^This problem is still there\. It started 3 hours \d+ minutes? ago\.\n\nThe guard on the server/);
  world.live(10);
  assert.deepEqual(world.subjects(), [REPORTS]);
  world.live(12 * 60);
  assert.deepEqual(world.subjects(), [], 'no reminder after it is over');
  world.live(40, { beats: false });
  assert.deepEqual(world.subjects(), [SILENT], 'the next silence is told again');
});

scenario('an alert is a sign of life too, a test message is not', world => {
  world.beat();
  for (let i = 0; i < 6; i++) {
    world.live(10, { beats: false });
    world.say('alert', `disk_${i}`);
  }
  assert.ok(world.mails.every(mail => mail.by === 'doPost'));
  world.news();
  for (let i = 0; i < 6; i++) {
    world.live(5, { beats: false });
    world.say('test', `t${i}`);
  }
  assert.ok(world.subjects().includes(SILENT));
});

scenario('what the first version of this script stored does no harm', world => {
  world.live(10);
  const old = {
    ...world.state(), site: { at: 5, okAt: 0, bad: 7, since: 5, sure: 6, told: 0, back: 0, why: { dashboard: 'does not answer' } },
    quiet: { told: 0, from: 0 }, mail: { at: 0, n: 0 }, run: 5, time: { left: 400, at: 5 }
  };
  world.props.set('STATE', JSON.stringify(old));
  world.live(60);
  assert.deepEqual(world.mails, []);
  for (const name of ['site', 'mail', 'run', 'time']) assert.ok(!(name in world.state()), name);
  world.live(4 * 60, { beats: false });
  assert.deepEqual(world.subjects(), [SILENT, REMINDER]);
  const { told, from } = world.state().quiet;
  world.props.set('STATE', JSON.stringify({ ...world.state(), quiet: { told, from } }));
  world.live(7 * 60, { beats: false });
  assert.deepEqual(world.subjects(), [REMINDER, REMINDER], 'a silence that the first version reported');
});

// ---- Limits --------------------------------------------------------------------------------------

scenario('40 emails a day per recipient count, but the first about a new problem always goes out', world => {
  world.say('alert', 'memory_warn');
  for (let i = 0; i < 30; i++) {
    world.pass(MINUTE);
    world.say('alert', 'memory_warn', { subject: `Memory again ${i}` });
  }
  assert.equal(world.news().length, 20, '20 emails to 2 people');
  assert.equal(world.state().held.length, 11);

  world.say('alert', 'dialysis_task');
  assert.deepEqual(world.subjects(), ['[ADD server] dialysis_task alert'], 'a new problem on the server');
  world.beat();
  world.live(25, { beats: false });
  assert.deepEqual(world.subjects(), [SILENT], 'the silence of the server');
  world.say('recovery', 'dialysis_task');
  world.live(10);
  assert.deepEqual(world.subjects(), [], 'the rest waits');
  world.say('alert', 'dialysis_task');
  assert.deepEqual(world.subjects(), [], 'people were told minutes ago that this is down');
  world.live(190);
  world.say('recovery', 'dialysis_task');
  world.say('alert', 'dialysis_task');
  assert.deepEqual(world.subjects(), ['[ADD server] dialysis_task alert'], 'after 3 hours it is a new problem');

  world.live(12 * 60);
  const late = world.news();
  assert.equal(late.length, 1, 'one email the next day, not a second flood');
  assert.ok(late[0].at >= at('2026-12-23T00:00:00') && late[0].at < at('2026-12-23T00:10:00'));
  assert.equal(late[0].subject, '[ADD server] 15 earlier messages, sent late');
  for (const text of ['Memory again 19', 'Memory again 29', 'dialysis_task recovery', 'The server is reporting again']) {
    assert.ok(late[0].body.includes(text), text);
  }
  assert.ok(![...world.props.keys()].some(key => key.startsWith('HELD_')));
});

scenario('when a known problem gets worse, the daily limit does not hold that back', world => {
  for (let i = 0; i < 20; i++) world.say('alert', 'memory_warn', { time: iso(world.now + i * SECOND) });
  world.news();
  for (const news of [HANGS, ADD_DOWN, URGENT]) {
    world.say('alert', 'docker_engine', news);
    assert.deepEqual(world.subjects(), [`[ADD server] ${news.subject}`]);
    world.live(20);
    world.say('alert', 'docker_engine', { ...news, subject: `Reminder: ${news.subject}` });
    assert.deepEqual(world.subjects(), [], 'a reminder is not news');
    world.pass(MINUTE);
  }
  world.say('recovery', 'docker_engine');
  world.live(20);
  for (const news of [HANGS, ADD_DOWN, URGENT]) {
    world.say('alert', 'docker_engine', news);
    world.pass(MINUTE);
  }
  assert.deepEqual(world.subjects(), [], 'people were told the worst less than an hour ago');
});

scenario('a problem that gets worse all day cannot use up what Google allows', world => {
  world.quota = 100;
  world.live(10);
  while (world.now < at('2026-12-22T22:00:00')) {
    for (const news of [HANGS, ADD_DOWN, URGENT]) {
      world.say('alert', 'docker_engine', news);
      world.live(5);
    }
    world.say('recovery', 'docker_engine');
    world.live(5);
  }
  world.news();
  world.say('alert', 'dialysis_task');
  assert.deepEqual(world.subjects(), ['[ADD server] dialysis_task alert'], 'a new problem is still told');
});

scenario('a server that comes and goes all day cannot use up what Google allows', world => {
  world.quota = 100;
  world.live(10);
  for (let i = 0; i < 25; i++) {
    world.live(25, { beats: false });
    world.live(10);
  }
  const people = 2 * world.news().filter(mail => mail.at < at('2026-12-23T00:00:00')).length;
  assert.ok(people >= 40 && people <= 50, `${people} emails`);
});

scenario('a reminder that may not go out today comes tomorrow with fresh facts', world => {
  for (let i = 0; i < 25; i++) world.say('alert', 'memory_warn', { time: iso(world.now + i * SECOND) });
  world.beat();
  world.live(13 * 60, { beats: false });
  world.news();
  world.live(70, { beats: false });
  const reminder = world.news().find(mail => mail.subject === REMINDER);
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
    assert.equal(mail.subject, '[ADD server] Late message from 10:10 on 22 Dec 2026: docker_engine alert');
    assert.match(mail.body, /^This email is late\. It was written at 10:10 on 22 Dec 2026, when .*\n\nDocker stopped at 10:09\./);

    broken(true);
    world.live(60, { beats: false });
    world.live(20);
    broken(false);
    world.live(10);
    const [both, ...others] = world.news();
    assert.equal(others.length, 0);
    assert.ok(both.body.indexOf('has gone silent') >= 0);
    assert.ok(both.body.indexOf('has gone silent') < both.body.indexOf('is reporting again'));
  });
}

scenario('an email that failed goes out before the news that came after it', world => {
  world.mailWorks = false;
  world.say('alert', 'docker_engine', ADD_DOWN);
  world.pass(2 * MINUTE);
  world.mailWorks = true;
  world.say('recovery', 'docker_engine', { subject: 'ADD is working again' });
  world.live(10);
  assert.deepEqual(world.subjects(), [
    '[ADD server] Late message from 10:00 on 22 Dec 2026: ADD is down, the automatic repair has started',
    '[ADD server] ADD is working again'
  ]);

  world.mailWorks = false;
  world.live(30, { beats: false });
  world.beat();
  world.mailWorks = true;
  world.live(10);
  const [silent, back, ...more] = world.subjects();
  assert.match(silent, /^\[ADD server\] Late message from 10:\d\d on 22 Dec 2026: The server has gone silent$/);
  assert.equal(back, REPORTS);
  assert.deepEqual(more, []);
});

scenario('good news from yesterday does not look like news from today', world => {
  for (let i = 0; i < 20; i++) world.say('alert', 'memory_warn', { time: iso(world.now + i * SECOND) });
  world.say('alert', 'docker_engine', ADD_DOWN);
  world.live(10);
  world.say('recovery', 'docker_engine', { subject: 'ADD is working again' });
  world.live(200);
  world.say('alert', 'docker_engine', ADD_DOWN);
  assert.equal(world.news().length, 22, 'ADD is down again');
  while (world.now < at('2026-12-23T00:10:00')) world.live(5);
  assert.deepEqual(world.subjects(), ['[ADD server] Late message from 10:10 on 22 Dec 2026: ADD is working again']);
});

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

scenario('strange text is not refused, because the guard would try it again for two days', world => {
  world.quota = 0;
  ['\ud83d'.repeat(1600), '"'.repeat(4800), '\\'.repeat(4800)].forEach((body, i) => world.say('alert', `m${i}`, { body }));
  assert.equal(world.state().held.length, 3);
});

scenario('damaged storage does not stop the watch', world => {
  world.props.set('STATE', '{"beat":');
  world.props.set('SEEN', 'x');
  world.live(10);
  world.say('alert', 'memory_warn');
  assert.equal(world.mails.length, 1);
});

scenario('a normal day uses little of the run time that Google allows', world => {
  world.live(24 * 60);
  assert.ok(world.triggerMinutes() < 15, `${world.triggerMinutes().toFixed(1)} minutes`);
});

scenario('when another run holds the lock, nothing is claimed to be done', world => {
  world.live(30);
  world.lock = { name: 'another run' };
  assert.throws(() => world.run('watch'), /nothing was checked this time/);
  assert.throws(() => world.run('weekly'), /the weekly email was not sent/);
  assert.throws(() => world.run('setup'), /the test email was not sent: other runs were busy/);
  world.lock = null;
  assert.deepEqual(world.mails, []);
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
    assert.match(mail.body, /\n\nGuard on the server: has never reported\.\n\n/);
  }
  assert.match(world.logs.join('\n'), /Test email sent to 2 address\(es\)\. Set-up is complete\./);
  assert.doesNotMatch(world.logs.join('\n'), /@/);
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

scenario('the weekly email says that the server is being watched', { start: '2026-12-14T09:00:00' }, world => {
  world.live(10);
  world.say('alert', 'memory_warn');
  world.live(5 * 24 * 60);
  world.say('alert', 'disk_c');
  world.say('recovery', 'disk_c');
  world.live(30, { beats: false });
  while (world.now < at('2026-12-21T09:15:00')) world.live(60);
  world.news();
  world.run('weekly');
  const [mail, ...more] = world.news();
  assert.equal(more.length, 0);
  assert.equal(mail.subject, '[ADD server] Weekly check: the server is being watched');
  assert.match(mail.body, /Guard on the server: works, last report at 09:\d\d on 21 Dec 2026\./);
  assert.ok(mail.body.includes(`\n\nThe last report of the guard said: ${GOOD}\n\n`));
  assert.match(mail.body, /Alert emails in the last 7 days: 2\./, 'the disk and the silence, not the memory alert before');
  assert.match(mail.body, /\n\nNothing to do, unless the last report of the guard names a problem\.$/);
});

scenario('the weekly email does not claim what is not true', world => {
  const weekly = () => {
    world.news();
    world.run('weekly');
    const [mail] = world.news();
    assert.equal(mail.subject, '[ADD server] Weekly check: the server is NOT being watched');
    assert.match(mail.body, /What you need to do: Ask the person who looks after the server to check this today\.$/);
    assert.doesNotMatch(mail.body, /Nothing to do/);
    return mail.body;
  };
  assert.match(weekly(), /^The server is not being watched\. The guard on the server has never reported\./);
  world.live(30);
  world.live(30, { beats: false });
  assert.match(weekly(), /^The server is not being watched\. The guard on the server has gone silent\./);
});

scenario('the weekly email notices that nobody looks for a silent server any more', world => {
  world.live(30);
  for (let i = 0; i < 20; i++) {
    world.pass(5 * MINUTE);
    world.beat();
  }
  world.run('weekly');
  const [mail] = world.news();
  assert.equal(mail.subject, '[ADD server] Weekly check: the server is NOT being watched');
  assert.match(mail.body, /^The server is not being watched\. Google no longer checks every 5 minutes/);
  assert.match(mail.body, /check this today\.$/);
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
  assert.match(log, /Last check for silence: 10:25 on 22 Dec 2026\n/);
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

for (const part of [1, 2, 3, 4]) test(`after any week, people know the truth, part ${part} of 4`, () => {
  for (let seed = part; seed <= 40; seed += 4) {
    let x = seed * 2654435761 >>> 0;
    const random = n => { x = (x * 1664525 + 1013904223) >>> 0; return Math.floor(x / 2 ** 32 * n); };
    const pick = list => list[random(list.length)];
    const world = new World();
    world.live(30);
    for (let i = 0; i < 60; i++) {
      world.mailWorks = random(8) > 0;
      if (!random(3)) world.say(pick(['alert', 'recovery', 'alert', 'test']), pick(['docker_engine', 'memory_warn', 'add_api']));
      world.live(5 * (1 + random(20)), { beats: random(3) > 0, beatAt: 0.2 + random(45) / 10 });
    }
    world.mailWorks = true;
    const calm = Math.ceil(seed / 4) % 2;
    world.live(26 * 60, { beats: Boolean(calm) });

    // Late emails hold several messages; put everything back in the order in which it was written.
    const told = world.mails.flatMap(mail => (mail.body.includes('==========\n')
      ? mail.body.split('==========\n').slice(1).map(part => {
        const [when, subject] = part.split('\n');
        return { at: moment(when), subject };
      })
      : [{ at: written(mail), subject: mail.subject.replace('[ADD server] ', '') }]))
      .sort((a, b) => a.at - b.at).map(mail => mail.subject)
      .filter(subject => /gone silent|reporting again/.test(subject));
    assert.match(told.at(-1) || 'reporting again', calm ? /reporting again/ : /gone silent/, `seed ${seed}`);

    // Good and bad news take turns: nobody hears "silent" twice, or "back" without "silent" before.
    const turns = told.filter(subject => !subject.startsWith('Reminder'));
    turns.forEach((subject, i) => assert.match(subject, i % 2 ? /reporting again/ : /gone silent/, `seed ${seed}: ${turns.join(' | ')}`));

    assert.deepEqual(world.faults, [], `seed ${seed}`);
    for (let day = at('2026-12-22T00:00:00'); day < world.now; day += DAY) {
      const people = 2 * world.mails.filter(mail => mail.at >= day && mail.at < day + DAY).length;
      assert.ok(people <= 100, `seed ${seed}: ${people} emails in one day`);
    }
  }
});
