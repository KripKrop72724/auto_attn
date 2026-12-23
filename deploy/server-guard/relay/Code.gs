/**
 * Emails for the ADD server. Google Apps Script, V8 runtime.
 *
 * This runs in the owner's own Google account, outside the server, and does two jobs:
 *   doPost()  emails the messages that the guard on the server sends.
 *   watch()   notices when the guard goes silent, because then the whole server may be down.
 * weekly() sends a sign of life every Monday, so that silence can be told apart from broken alerts.
 *
 * It does not open ADD itself: the firewall lets nobody in from outside Pakistan, and Google's
 * computers are outside. The guard watches ADD, and this script watches the guard.
 *
 * Setting it up:
 *   1. Make a project on script.google.com with this file and appsscript.json.
 *   2. Project Settings > Script Properties: add RECIPIENTS, email addresses with commas between.
 *   3. Run setup() and allow what Google asks. A test email arrives.
 *   4. Deploy > New deployment > Web app. Its address goes into "relayUrl" on the server and
 *      nowhere else: whoever knows it can send messages.
 * After a change of this file: Deploy > Manage deployments > Edit > New version. The address stays
 * the same. Without that, watch() already runs the new code and doPost() still the old one.
 * status() logs what is known now. Deleting the script property STATE forgets all history.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TIME_ZONE = 'Asia/Karachi';
const DASHBOARD = 'https://attendancedevices.slichealth.com';

const SILENT_AFTER = 15 * MINUTE;      // the guard reports every 5 minutes
const REMIND_FIRST = 3 * HOUR;
const REMIND_NEXT = 6 * HOUR;

const DAILY_CAP = 40;                  // emails a day, counted per recipient (Google allows 100)
const MAX_RECIPIENTS = 10;
const SENDER_NAME = 'ADD server alerts';
const SUBJECT_PREFIX = '[ADD server]';
const EMAIL = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"'.]+$/;

const KINDS = ['heartbeat', 'alert', 'recovery', 'test'];
const GUARD = '*guard';                // the id of our own alert; the server cannot send a star
const MAX_POST = 10 * 1024;
const LOCK_WAIT = 25 * SECOND;

// Google refuses a stored value over 9 KB. These limits keep every value well below that.
const MAX_VALUE = 8500;
const MAX_REPORT = 1200;
const MAX_HELD_BODY = 4000;
const MAX_HELD = 40;
const MAX_IDS = 20;
const MAX_SEEN = 60;
const MAX_ALERTS = 150;


// ---- What Google and the owner call ------------------------------------------------------------

function doGet() {
  return ContentService.createTextOutput('ok');
}

function doPost(e) {
  let error;
  try {
    error = receive_(e);
  } catch (problem) {
    log_('A message could not be handled: ' + problem);
    error = 'internal error';
  }
  return ContentService
    .createTextOutput(JSON.stringify(error ? { ok: false, error: error } : { ok: true }))
    .setMimeType(ContentService.MimeType.JSON);
}

/** Every 5 minutes. */
function watch() {
  const done = locked_(function () {
    const now = Date.now();
    const st = load_();
    st.looked = now;
    sendHeld_(st, now);
    report_(st, now);
    save_(st);
    log_(guardLine_(st, now));
    return true;
  }, false);
  if (!done) throw new Error('Other runs were busy for too long, so nothing was checked this time.');
}

/** Monday morning. */
function weekly() {
  const done = locked_(function () {
    const now = Date.now();
    const st = load_();
    const missing = !st.beat ? 'The guard on the server has never reported.'
      : isSilent_(st, now) ? 'The guard on the server has gone silent.'
      : now - st.looked > HOUR ? 'Google no longer checks every 5 minutes if the whole server has gone silent.' : '';
    const alerts = recentAlerts_(st, now).length;
    tell_(st, now, 'weekly', '', {
      subject: missing ? 'Weekly check: the server is NOT being watched' : 'Weekly check: the server is being watched',
      body: letter_([
        missing ? 'The server is not being watched. ' + missing : 'The server is being watched.',
        guardLine_(st, now),
        guardSaid_(st),
        'Alert emails in the last 7 days: ' + alerts + (alerts < MAX_ALERTS ? '' : ' or more') + '.'
          + (alerts ? ' If you did not get them, look in your junk folder.' : ''),
        'This email comes every Monday morning. If it stops coming, the alerts are broken.',
        missing ? 'What you need to do: Ask the person who looks after the server to check this today.'
          : 'Nothing to do, unless the last report of the guard names a problem.'
      ])
    });
    save_(st);
    return true;
  }, false);
  if (!done) throw new Error('Other runs were busy for too long, so the weekly email was not sent.');
}

/** Run this once by hand, and again after changing RECIPIENTS. Running it twice does no harm. */
function setup() {
  const given = addresses_();
  const wrong = given.filter(function (address) { return !EMAIL.test(address); });
  if (!given.length) {
    throw new Error('Add the script property RECIPIENTS first (Project Settings > Script Properties): '
      + 'the email addresses, with commas between them.');
  }
  if (wrong.length) throw new Error('RECIPIENTS holds something that is not an email address: ' + wrong.join(', '));
  if (given.length > MAX_RECIPIENTS) throw new Error('RECIPIENTS may hold at most ' + MAX_RECIPIENTS + ' addresses.');

  // The new triggers come first, so that a failure here never leaves the server unwatched.
  const old = ScriptApp.getProjectTriggers().filter(function (trigger) {
    return ['watch', 'weekly'].indexOf(trigger.getHandlerFunction()) >= 0;
  });
  ScriptApp.newTrigger('watch').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('weekly').timeBased()
    .onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(9).nearMinute(0).inTimezone(TIME_ZONE).create();
  old.forEach(function (trigger) { ScriptApp.deleteTrigger(trigger); });
  log_('Triggers: ' + old.length + ' old removed, 2 made (every 5 minutes, and Monday 9:00 AM).');

  const problem = locked_(function () {
    const now = Date.now();
    const st = load_();
    const result = send_(st, now, 'Test: alert emails work', letter_([
      'This is a test. Emails about the ADD server will come to this address.',
      guardLine_(st, now),
      'You get an email when something is wrong on the server, when the whole server goes silent, and every '
        + 'Monday morning as a sign that this still works.',
      'What you need to do: If this email was in your junk folder, mark it as not junk.'
    ]), false);
    save_(st);
    return result;
  }, 'other runs were busy');
  if (problem) throw new Error('The triggers are ready, but the test email was not sent: ' + problem);
  log_('Test email sent to ' + given.length + ' address(es). Set-up is complete.');
}

/** Run this by hand to see what is known now. */
function status() {
  const now = Date.now();
  const st = load_();
  const triggers = ScriptApp.getProjectTriggers().map(function (trigger) { return trigger.getHandlerFunction(); });
  log_([
    'Recipients: ' + recipients_().length,
    'Triggers: ' + (triggers.join(', ') || 'none, run setup()'),
    guardLine_(st, now),
    'Last check for silence: ' + (st.looked ? pkt_(st.looked) : 'never'),
    'Last report of the guard said: ' + (st.beat && st.beat.text ? st.beat.text : 'nothing'),
    'People were told that the guard is silent: ' + (st.quiet.told ? 'yes, at ' + pkt_(st.quiet.told) : 'no'),
    'Alert emails in the last 7 days: ' + recentAlerts_(st, now).length,
    'Emails today: ' + (st.sent.day === day_(now) ? st.sent.n : 0) + ' of ' + DAILY_CAP
      + ' (Google allows ' + MailApp.getRemainingDailyQuota() + ' more)',
    'Emails waiting for a free day: ' + st.held.length
  ].join('\n'));
}


// ---- Messages from the guard -------------------------------------------------------------------

/** Handles one message. Returns '' when it is done, or a short reason why it was refused. */
function receive_(e) {
  const text = e && e.postData ? e.postData.contents : '';
  if (typeof text !== 'string' || !text) return 'empty message';
  if (text.length > MAX_POST || bytes_(text) > MAX_POST) return 'message too big';
  let raw;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (problem) {
    return 'not JSON';
  }
  if (!raw || raw.v !== 1) return 'unknown version';
  if (KINDS.indexOf(raw.kind) < 0) return 'unknown kind';
  const other = ['id', 'subject', 'body', 'host', 'time'].filter(function (name) {
    return raw[name] !== undefined && raw[name] !== null && typeof raw[name] !== 'string';
  });
  if (other.length) return other[0] + ' is not plain text';

  const id = token_(raw.id, 60) || 'server';
  const time = token_(raw.time, 40);
  const host = cut_(oneLine_(raw.host), 60);
  const subject = oneLine_(raw.subject);
  const body = plain_(raw.body);
  if (raw.kind !== 'heartbeat') {
    if (!subject && !body) return 'nothing to send';
    if (!recipients_().length) return 'RECIPIENTS is not set';
  }

  return locked_(function () {
    const now = Date.now();
    const st = load_();
    if (raw.kind !== 'test') st.sign = now;
    if (raw.kind === 'heartbeat') {
      st.beat = { at: now, time: time, host: host, text: cut_(body || subject, MAX_REPORT) };
      save_(st);
      return '';
    }

    // The guard sends a message again when it did not get the answer.
    const seen = read_('SEEN', []);
    const key = [raw.kind, id, time].join('|');
    if (!time || seen.indexOf(key) < 0) {
      const written = Date.parse(raw.time) || 0;
      tell_(st, now, raw.kind, id, {
        subject: subject || 'Message from the server',
        body: letter_([
          body,
          'Sent by the guard on ' + (host || 'the server')
            + (written ? ' at ' + pkt_(written) + ' (Pakistan time).' : '.')
            + (written && now - written > 10 * MINUTE ? '\nIt could only be delivered at ' + pkt_(now) + '.' : '')
        ])
      });
      // "The guard cannot repair it" has no good news of its own: it is over when Docker is back.
      if (raw.kind === 'recovery' && id === 'docker_engine') close_(st, 'docker_repair', now);
      if (time) write_('SEEN', seen.concat(key).slice(-MAX_SEEN));
    }
    save_(st);
    return '';
  }, 'busy, try again');
}


// ---- Watching the guard ------------------------------------------------------------------------

function isSilent_(st, now) {
  return Boolean(st.beat) && now - st.sign >= SILENT_AFTER;
}

/** Tells people once when the guard goes silent, reminds them, and tells them when it is back. */
function report_(st, now) {
  const q = st.quiet;
  const silent = isSilent_(st, now);
  if (silent && !q.told) {
    tell_(st, now, 'alert', GUARD, silence_(st, false, 0));
    st.quiet = { told: now, from: st.sign, last: now, n: 0 };
  } else if (silent && now - q.last >= (q.n ? REMIND_NEXT : REMIND_FIRST)) {
    const mail = silence_(st, true, now - st.sign);
    // Not kept for later when it may not go out: the next run tries again.
    if (send_(st, now, mail.subject, mail.body, false)) return;
    st.quiet = { told: q.told, from: q.from, last: now, n: q.n + 1 };
    countAlert_(st, now);
  } else if (!silent && q.told) {
    tell_(st, now, 'recovery', GUARD, {
      subject: 'The server is reporting again',
      body: letter_([
        'The guard on the server is reporting again.\nIt was silent for about ' + lasting_(st.sign - q.from)
          + ', from ' + pkt_(q.from) + ' to about ' + pkt_(st.sign) + '.',
        st.beat.at > q.from ? guardSaid_(st) : '',    // not the one from before the silence
        // After a restart ADD stays off until somebody signs in, so this must not say "nothing to do".
        'Please wait a few minutes. If something is still wrong, the guard sends you a separate email that says '
          + 'what to do. If no email comes, there is nothing to do.'
      ])
    });
    st.quiet = { told: 0, from: 0, last: 0, n: 0 };
  }
}

function silence_(st, reminder, age) {
  const host = st.beat.host ? ' (' + st.beat.host + ')' : '';
  return {
    subject: (reminder ? 'Reminder: the' : 'The') + ' server has gone silent',
    body: letter_([
      reminder ? 'This problem is still there. It started ' + lasting_(age) + ' ago.' : '',
      'The guard on the server' + host + ' normally reports every 5 minutes. It has not reported since '
        + pkt_(st.sign) + '.\nThe server may be off, its internet may be down, or only the guard has stopped. '
        + 'This email comes from outside the server and cannot see which one it is.',
      guardSaid_(st),
      'What is being done: Nothing can be repaired from outside. You get an email when the server reports again.',
      'What you need to do: Open ADD now: ' + DASHBOARD + '\n'
        + '- ADD opens: the server is on. Ask the person who looks after it to check the guard today, because '
        + 'until then nobody is told about new problems.\n'
        + '- ADD does not open: ask someone in the server room to check now that the server is on and that its '
        + 'internet works. If it is on, do not restart it without asking the person who looks after it, because '
        + 'the dialysis job runs there too. After a restart the Windows user that runs ADD must sign in, or ADD '
        + 'stays off.'
    ])
  };
}

function guardSaid_(st) {
  return st.beat && st.beat.text ? 'The last report of the guard said: ' + st.beat.text : '';
}

function guardLine_(st, now) {
  return 'Guard on the server: ' + (!st.beat ? 'has never reported'
    : (isSilent_(st, now) ? 'silent since ' : 'works, last report at ') + pkt_(st.sign)) + '.';
}


// ---- Sending -----------------------------------------------------------------------------------

/**
 * Emails something now, or keeps it for the next day when no more email may go out.
 * The first email about a new outage is never held back by the daily cap. An outage is not new when
 * the last email people got about it said "down", less than 3 hours ago: that way one problem that
 * comes and goes all day cannot use up what Google allows. But when it is worse than that email
 * said, it is news again.
 */
function tell_(st, now, kind, id, mail) {
  sendHeld_(st, now);                  // older news first, or an old "down" would come after "works again"
  const x = kind === 'alert' || kind === 'recovery' ? entry_(st, id) : null;
  const weight = weight_(mail);
  let first = false;
  if (kind === 'alert') {
    if (!isOpen_(x, now) && now - x.mailed >= REMIND_FIRST) x.worst = -1;
    first = weight > x.worst;
    x.a = now;
    countAlert_(st, now);
  }
  const problem = send_(st, now, mail.subject, mail.body, first);
  if (kind === 'recovery') x.r = now;
  if (x && !problem) {
    x.mailed = kind === 'alert' ? now : 0;
    x.worst = kind === 'alert' ? Math.max(x.worst, weight) : -1;
  }
  if (problem) {
    log_('Email kept for later: ' + problem);
    hold_(st, now, mail);
    st.heldFirst = st.heldFirst || first;
  }
}

/**
 * How bad an alert is: 2 when a person must act, 1 when ADD is down, else 0. The guard uses one id
 * for "Docker does not answer, ADD still works", "ADD is down" and "a person is needed".
 */
function weight_(mail) {
  if (/What you need to do: (?!Nothing)/.test(mail.body)) return 2;
  return /ADD is down/.test(mail.subject) ? 1 : 0;
}

/** Sends one plain text email to everyone. Returns '' when it is sent, or the reason why not. */
function send_(st, now, subject, body, first) {
  const to = recipients_();
  const problem = noRoom_(st, now, to.length, first);
  if (problem) return problem;
  let line = oneLine_(subject);
  if (line.indexOf(SUBJECT_PREFIX) !== 0) line = SUBJECT_PREFIX + ' ' + line;
  try {
    MailApp.sendEmail({ to: to.join(','), name: SENDER_NAME, subject: cut_(line, 200), body: body });
  } catch (refused) {
    return String(refused);
  }
  st.sent.n += to.length;
  return '';
}

function noRoom_(st, now, count, first) {
  if (!count) return 'RECIPIENTS is not set';
  if (st.sent.day !== day_(now)) st.sent = { day: day_(now), n: 0 };
  if (!first && st.sent.n + count > DAILY_CAP) return 'the limit of ' + DAILY_CAP + ' emails a day is reached';
  try {
    if (MailApp.getRemainingDailyQuota() < count) return 'Google allows no more email today';
  } catch (problem) {
    return String(problem);
  }
  return '';
}

function hold_(st, now, mail) {
  if (st.held.length >= MAX_HELD) {
    PropertiesService.getScriptProperties().deleteProperty('HELD_' + st.held.shift());
    st.dropped += 1;
  }
  st.lastHeld += 1;
  write_('HELD_' + st.lastHeld, {
    at: now, subject: cut_(oneLine_(mail.subject), 200), body: cut_(mail.body, MAX_HELD_BODY)
  });
  st.held.push(st.lastHeld);
}

/** Sends everything that was held back, as one email so that it does not fill the next day too. */
function sendHeld_(st, now) {
  if (!st.held.length || noRoom_(st, now, recipients_().length, st.heldFirst)) return;
  const mails = st.held.map(function (n) { return read_('HELD_' + n, {}); })
    .filter(function (mail) { return mail.at; });
  if (mails.length) {
    const late = 'the daily email limit was reached, or the email service did not work.';
    const one = mails.length === 1 && !st.dropped;
    const subject = one ? 'Late message from ' + pkt_(mails[0].at) + ': ' + mails[0].subject
      : mails.length + ' earlier messages, sent late';
    const body = one
      ? 'This email is late. It was written at ' + pkt_(mails[0].at) + ', when ' + late + '\n\n' + mails[0].body
      : letter_([
        'These messages are late. When they were written, ' + late,
        st.dropped ? st.dropped + ' older messages were dropped, because too many were waiting.' : ''
      ].concat(mails.map(function (mail) {
        return '==========\n' + pkt_(mail.at) + '\n' + mail.subject + '\n\n' + mail.body;
      })));
    if (send_(st, now, subject, body, st.heldFirst)) return;
  }
  st.held.forEach(function (n) { PropertiesService.getScriptProperties().deleteProperty('HELD_' + n); });
  st.held = [];
  st.heldFirst = false;
  st.dropped = 0;
}

/**
 * What is known about one id: last alert, last recovery, when people were last told "down", and the
 * worst that they were told then (see weight_; -1 is nothing).
 */
function entry_(st, id) {
  const x = Object.assign({ id: id, a: 0, r: 0, mailed: 0, worst: -1 },
    st.ids.filter(function (y) { return y.id === id; })[0]);
  st.ids = st.ids.filter(function (y) { return y.id !== id; }).concat(x).slice(-MAX_IDS);
  return x;
}

/** The guard repeats an open alert at least every 6 hours. What it stopped repeating is over. */
function isOpen_(x, now) {
  return x.a > x.r && now - x.a < REMIND_NEXT + HOUR;
}

function close_(st, id, now) {
  st.ids.filter(function (x) { return x.id === id && x.a > x.r; }).forEach(function (x) {
    x.r = now;
    x.mailed = 0;
  });
}

/** Alert emails are remembered as minutes, to count them in the weekly email. */
function countAlert_(st, now) {
  st.alerts = recentAlerts_(st, now).concat(Math.floor(now / MINUTE)).slice(-MAX_ALERTS);
}

function recentAlerts_(st, now) {
  return st.alerts.filter(function (minute) { return minute * MINUTE > now - 7 * DAY; });
}

function addresses_() {
  const text = PropertiesService.getScriptProperties().getProperty('RECIPIENTS') || '';
  return text.split(/[\s,;]+/).filter(function (address, i, all) { return address && all.indexOf(address) === i; });
}

function recipients_() {
  return addresses_().filter(function (address) { return EMAIL.test(address); }).slice(0, MAX_RECIPIENTS);
}


// ---- Storage -----------------------------------------------------------------------------------

/** Runs work() alone: doPost and watch can come at the same time. Returns busy if that fails. */
function locked_(work, busy) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT)) return busy;
  try {
    return work();
  } finally {
    lock.releaseLock();
  }
}

/** Only the names listed here are kept, so that what an older version stored disappears. */
function load_() {
  const st = {
    beat: null,                        // the last heartbeat: at, time, host, text
    sign: 0,                           // when the guard last sent anything
    looked: 0,                         // when watch() last ran
    quiet: { told: 0, from: 0, last: 0, n: 0 },  // its silence: told at, since, last email, reminders
    ids: [],
    alerts: [],
    sent: { day: '', n: 0 },
    held: [],                          // numbers of the emails waiting in HELD_1, HELD_2, ...
    heldFirst: false,                  // one of them is the first about an outage: no daily cap
    lastHeld: 0,
    dropped: 0
  };
  const saved = read_('STATE', {});
  Object.keys(st).forEach(function (name) {
    if (saved[name] !== undefined) st[name] = saved[name];
  });
  // The first version did not store when it last sent an email about the silence.
  if (!st.quiet.last) st.quiet = { told: st.quiet.told, from: st.quiet.from, last: st.quiet.told, n: 0 };
  return st;
}

function save_(st) {
  write_('STATE', st);
}

function read_(name, fallback) {
  const text = PropertiesService.getScriptProperties().getProperty(name);
  if (!text) return fallback;
  try {
    return JSON.parse(text) || fallback;
  } catch (problem) {
    log_(name + ' was damaged and starts again from nothing.');
    return fallback;
  }
}

function write_(name, value) {
  const text = JSON.stringify(value);
  if (bytes_(text) > MAX_VALUE) throw new Error(name + ' is too big to store.');
  PropertiesService.getScriptProperties().setProperty(name, text);
}


// ---- Text --------------------------------------------------------------------------------------

function letter_(paragraphs) {
  return paragraphs.filter(Boolean).join('\n\n');
}

/** Pakistan is 5 hours ahead of UTC all year. The guard writes times the same way: 10:28 on 22 Dec 2026 */
function pkt_(ms) {
  const d = new Date(ms + 5 * HOUR);
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
  return d.toISOString().slice(11, 16) + ' on ' + d.getUTCDate() + ' ' + month + ' ' + d.getUTCFullYear();
}

function day_(ms) {
  return new Date(ms + 5 * HOUR).toISOString().slice(0, 10);
}

function lasting_(ms) {
  const say = function (n, word) { return n ? n + ' ' + word + (n === 1 ? '' : 's') : ''; };
  const minutes = Math.floor(ms / MINUTE);
  const days = Math.floor(minutes / 1440);
  return [say(days, 'day'), say(Math.floor(minutes / 60) % 24, 'hour'), days ? '' : say(minutes % 60, 'minute')]
    .filter(Boolean).join(' ') || 'less than a minute';
}

/** Plain text: line breaks stay, other control characters go. Half an emoji becomes a question mark. */
function plain_(text) {
  return String(text || '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, '')
    .replace(/[\uD800-\uDFFF]/gu, '?').trim();
}

function oneLine_(text) {
  return plain_(text).replace(/\s+/g, ' ');
}

/** A short name that is safe to store and compare. */
function token_(text, max) {
  return String(text || '').trim().replace(/[^A-Za-z0-9._:+-]/g, '_').slice(0, max);
}

/** Google counts bytes, not letters. Half of a surrogate pair counts as 2 of its 4 bytes. */
function bytes_(text) {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    n += c < 0x80 ? 1 : c < 0x800 || (c >= 0xD800 && c < 0xE000) ? 2 : 3;
  }
  return n;
}

function cut_(text, max) {
  if (bytes_(text) <= max) return text;
  let end = 0;
  for (let used = 3; end < text.length; end++) {
    used += bytes_(text.charAt(end));
    if (used > max) break;
  }
  return text.slice(0, end).replace(/[\uD800-\uDBFF]$/, '') + '...';
}

function log_(text) {
  Logger.log(text);
}
