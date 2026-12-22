/**
 * Emails for the ADD server. Google Apps Script, V8 runtime.
 *
 * This runs in the owner's own Google account, outside the server, and does two jobs:
 *   doPost()  emails the messages that the guard on the server sends.
 *   watch()   looks at ADD from outside every 5 minutes, and notices when the guard goes silent.
 * weekly() sends a sign of life every Monday, so that silence can be told apart from broken alerts.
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

const SITES = [
  {
    key: 'dashboard',
    name: 'Dashboard (attendancedevices.slichealth.com)',
    url: 'https://attendancedevices.slichealth.com/api/public/v1/status',
    needsDevices: true
  },
  {
    key: 'gateway',
    name: 'Address the attendance devices use (autoattn.slichealth.com)',
    url: 'https://autoattn.slichealth.com/health/ready',
    needsDevices: false
  }
];
const NO_ANSWER = 'does not answer';
const ASK_LATER = 'If you get no email within one hour that the guard is back, ask the person who looks after '
  + 'the server to check it.';
const NEVER_REACHED = 'This check runs on Google computers outside Pakistan and has never reached ADD. '
  + 'If ADD works for you, ask the network team whether the firewall blocks visitors from other countries.';

const BAD_RUNS = 2;                    // bad runs in a row before anyone is told
const RETRY_AFTER = 15 * SECOND;       // between the two tries of one run
const SILENT_AFTER = 15 * MINUTE;      // no message from the guard for this long
const GUARD_FIRST = 30 * MINUTE;       // the guard has told people: leave it to the guard this long
const ADD_STARTS = 10 * MINUTE;        // the guard has repaired it: ADD may need this long to start
const REMIND_FIRST = 3 * HOUR;
const REMIND_NEXT = 6 * HOUR;

// The ids of the guard that mean "ADD is down": docker_engine, docker_repair, add_api, add_web and
// add_containers. All others (memory, disks, backup, dialysis, sign-in) are about something else.
const MEANS_ADD_DOWN = /^(docker|add)_/;

// Google stops a run after 6 minutes, and all triggers of the day after 90 minutes together. Its
// own limit for one fetch is 6 minutes too, so a site that hangs could use all of that up. Hence
// the short timeout, and run time is rationed: this much is earned per minute, this much can be
// saved up, and the sites are only asked while some is left. A normal day needs about 20 minutes;
// the worst day stays under 50.
const FETCH_TIMEOUT_S = 25;
const TIME_PER_MINUTE_S = 1.5;
const TIME_MAX_S = 480;
const RUN_LIMIT_S = 360;
const RUN_LOST = 280 * SECOND;         // a run still marked as busy after this long was cut off

const DAILY_CAP = 40;                  // emails a day, counted per recipient (Google allows 100)
const MAX_RECIPIENTS = 10;
const SENDER_NAME = 'ADD server alerts';
const SUBJECT_PREFIX = '[ADD server]';
const EMAIL = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"'.]+$/;

const KINDS = ['heartbeat', 'alert', 'recovery', 'test'];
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

/** Every 5 minutes. The lock is not held while the sites are asked: that can take minutes. */
function watch() {
  const started = Date.now();

  const plan = locked_(function () {
    const st = load_();
    if (st.run && started - st.run < RUN_LOST) return null;
    if (st.run) {
      // Google cut the last run off while it waited for an answer, so that was a bad run too.
      const why = {};
      SITES.forEach(function (site) { why[site.key] = NO_ANSWER; });
      judge_(st, st.run, { to: started, why: why, ok: false });
      spend_(st, started, RUN_LIMIT_S);
      st.run = 0;
      report_(st, started);
    }
    spend_(st, started, 0);
    const look = st.time.left > 0;
    if (look) st.run = started;
    save_(st);
    return { look: look, twice: st.site.bad < BAD_RUNS, sites: badFirst_(st.site) };
  }, null);
  if (!plan) {
    log_('Another run is still busy.');
    return;
  }

  const seen = plan.look ? look_(plan.sites, plan.twice) : null;

  const done = locked_(function () {
    const now = Date.now();
    const st = load_();
    if (st.run === started) st.run = 0;
    if (seen) judge_(st, started, seen);
    spend_(st, now, (now - started) / SECOND);
    save_(st);                         // what was seen is safe before any email goes out
    report_(st, now);
    sendHeld_(st, now);
    spend_(st, Date.now(), (Date.now() - now) / SECOND);
    save_(st);
    log_((seen ? '' : 'ADD not asked this time, to save run time.\n') + facts_(st, now));
    return true;
  }, false);
  if (!done) throw new Error('Other runs were busy for too long, so this check was not counted.');
}

/** Monday morning. */
function weekly() {
  const done = locked_(function () {
    const now = Date.now();
    const st = load_();
    const s = st.site;
    const missing = [];
    if (!st.beat) missing.push('The guard on the server has never reported.');
    else if (isSilent_(st, now)) missing.push('The guard on the server has gone silent.');
    if (!s.at) missing.push('ADD has not been checked from outside yet.');
    else if (now - s.at > HOUR) missing.push('The check from outside has stopped. It last ran at ' + pkt_(s.at) + '.');

    const down = isDown_(s);
    const alerts = recentAlerts_(st, now).length;
    tell_(st, now, 'weekly', '', {
      subject: 'Weekly check: ' + (missing.length ? 'NOT everything' : 'everything') + ' is being watched'
        + (down ? ', and ADD is down now' : ''),
      body: letter_([
        (missing.length ? 'Not everything is being watched. ' + missing.join(' ') : 'Everything is being watched.')
          + (down ? '\nADD cannot be reached from outside right now. You get a separate email about that.' : ''),
        facts_(st, now),
        guardSaid_(st),
        'Alert emails in the last 7 days: ' + alerts + (alerts < MAX_ALERTS ? '' : ' or more') + '.'
          + (alerts ? ' If you did not get them, look in your junk folder.' : ''),
        'This email comes every Monday morning. If it stops coming, the alerts are broken.',
        missing.length ? 'What you need to do: Ask the person who looks after the server to check this today.'
          : down ? 'What you need to do: Follow the separate email about ADD.' : 'Nothing to do.'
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

  // The new triggers come first, so that a failure here never leaves ADD unwatched.
  const old = ScriptApp.getProjectTriggers().filter(function (trigger) {
    return ['watch', 'weekly'].indexOf(trigger.getHandlerFunction()) >= 0;
  });
  ScriptApp.newTrigger('watch').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('weekly').timeBased()
    .onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(9).nearMinute(0).inTimezone(TIME_ZONE).create();
  old.forEach(function (trigger) { ScriptApp.deleteTrigger(trigger); });
  log_('Triggers: ' + old.length + ' old removed, 2 made (every 5 minutes, and Monday 9:00 AM).');

  const seen = look_(SITES, true);
  const problem = locked_(function () {
    const now = Date.now();
    const st = load_();
    const result = send_(st, now, 'Test: alert emails work', letter_([
      'This is a test. Emails about the ADD server will come to this address.',
      'Seen from outside just now:\n' + siteLines_(seen.why) + '\n' + guardLine_(st, now),
      seen.ok || st.site.okAt ? '' : NEVER_REACHED,
      'You get an email when ADD cannot be reached, when the guard on the server goes silent, and every '
        + 'Monday morning as a sign that this still works.',
      'What you need to do: If this email was in your junk folder, mark it as not junk.'
    ]), false);
    save_(st);
    return result;
  }, 'other runs were busy');
  log_('Seen from outside:\n' + siteLines_(seen.why));
  if (problem) throw new Error('The triggers are ready, but the test email was not sent: ' + problem);
  log_('Test email sent to ' + given.length + ' address(es). Set-up is complete.');
}

/** Run this by hand to see what is known now. */
function status() {
  const now = Date.now();
  const st = load_();
  const triggers = ScriptApp.getProjectTriggers().map(function (trigger) { return trigger.getHandlerFunction(); });
  if (st.sent.day !== day_(now)) st.sent.n = 0;
  log_([
    'Recipients: ' + recipients_().length,
    'Triggers: ' + (triggers.join(', ') || 'none, run setup()'),
    facts_(st, now),
    'Last check from outside: ' + (st.site.at ? pkt_(st.site.at) : 'never'),
    'Last report of the guard said: ' + (st.beat && st.beat.text ? st.beat.text : 'nothing'),
    'Problems told: '
      + ([st.site.told ? 'ADD' : '', st.quiet.told ? 'guard' : ''].filter(Boolean).join(', ') || 'none'),
    'Alert emails in the last 7 days: ' + recentAlerts_(st, now).length,
    'Emails today: ' + st.sent.n + ' of ' + DAILY_CAP
      + ' (Google allows ' + MailApp.getRemainingDailyQuota() + ' more)',
    'Emails waiting for a free day: ' + st.held.length,
    'Run time saved up: ' + Math.round(st.time.left) + ' seconds'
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

/** What the guard has reported about ADD being down. With openOnly, only what is not over yet. */
function guardAlerts_(st, now, openOnly) {
  return st.ids.filter(function (x) { return MEANS_ADD_DOWN.test(x.id) && (!openOnly || isOpen_(x, now)); });
}

/** The guard repeats an open alert at least every 6 hours. What it stopped repeating is over. */
function isOpen_(x, now) {
  return x.a > x.r && now - x.a < REMIND_NEXT + HOUR;
}

function latest_(list, name) {
  return list.reduce(function (latest, x) { return Math.max(latest, x[name]); }, 0);
}


// ---- Looking from outside ----------------------------------------------------------------------

/** Asks the sites. With twice, a site that fails is asked again about 15 seconds later. */
function look_(sites, twice) {
  const why = {};
  const asked = {};
  for (let i = 0; i < sites.length; i++) {
    const before = Date.now();
    why[sites[i].key] = ask_(sites[i]);
    asked[sites[i].key] = Date.now();
    // The outage is known already and this site still hangs: asking the other one only costs time.
    if (!twice && why[sites[i].key] && Date.now() - before > 10 * SECOND) break;
  }
  if (twice) {
    sites.filter(function (site) { return why[site.key]; }).forEach(function (site) {
      const wait = asked[site.key] + RETRY_AFTER - Date.now();
      if (wait > 0) Utilities.sleep(wait);
      why[site.key] = ask_(site);
    });
  }
  const ok = SITES.every(function (site) { return why[site.key] === ''; });
  return { to: Date.now(), why: why, ok: ok };
}

/** Returns '' when the site is healthy, or what is wrong with it. */
function ask_(site) {
  let code, text;
  try {
    const answer = UrlFetchApp.fetch(site.url, {
      muteHttpExceptions: true,
      followRedirects: false,          // a sign-in or blocking page must not look healthy
      timeoutSeconds: FETCH_TIMEOUT_S
    });
    code = answer.getResponseCode();
    text = site.needsDevices && code === 200 ? answer.getContentText() : '';
  } catch (problem) {
    if (/dns/i.test(problem)) return 'its internet name was not found';
    if (/ssl|certificate/i.test(problem)) return 'its security certificate was refused, it may have expired';
    return NO_ANSWER;
  }
  if (code !== 200) return 'answers with an error (code ' + code + ')';
  return site.needsDevices && !hasDevices_(text) ? 'answers, but without the device list' : '';
}

function hasDevices_(text) {
  try {
    return Array.isArray(JSON.parse(text).devices);
  } catch (problem) {
    return false;
  }
}

function badFirst_(s) {
  return SITES.filter(function (site) { return s.why[site.key]; })
    .concat(SITES.filter(function (site) { return !s.why[site.key]; }));
}

/** Counts what the run that began at started has seen. */
function judge_(st, started, seen) {
  const s = st.site;
  if (started <= s.at) return;         // this run, or a newer one, was counted already
  s.at = started;
  Object.assign(s.why, seen.why);
  if (!seen.ok) {
    if (!s.bad) {
      s.since = started;
      s.sure = seen.to;
    }
    s.bad += 1;
    s.back = 0;
    return;
  }
  s.okAt = seen.to;
  if (isDown_(s)) s.back = seen.to;
  else if (!s.back) s.bad = 0;
}

function isDown_(s) {
  return s.bad >= BAD_RUNS && !s.back;
}

function isSilent_(st, now) {
  return Boolean(st.beat) && now - st.sign >= SILENT_AFTER;
}

/** Keeps the account of trigger run time: earns since the last call, then pays. */
function spend_(st, now, seconds) {
  const earned = st.time.at ? (now - st.time.at) / MINUTE * TIME_PER_MINUTE_S : 0;
  const left = Math.min(TIME_MAX_S, st.time.left + earned) - seconds;
  st.time = { left: Math.round(left * 100) / 100, at: now };
}


// ---- Deciding what to tell ---------------------------------------------------------------------

/** Sends at most one email about ADD as seen from outside and about the silence of the guard. */
function report_(st, now) {
  const s = st.site;
  const silent = isSilent_(st, now);
  const down = isDown_(s);
  const guardTold = latest_(guardAlerts_(st, now, true), 'mailed');
  const siteOver = s.back > 0;
  const quietOver = st.quiet.told > 0 && !silent;
  let siteNew = down && !s.told;
  let quietNew = silent && !st.quiet.told;

  // When a server dies, ADD stops answering first and the guard counts as silent only 15 minutes
  // later. Wait until the guard has spoken again or has gone silent, so that people get one email
  // with the right cause and not two.
  if (!silent && st.beat && st.sign < s.sure) siteNew = false;
  if (s.bad && s.bad < BAD_RUNS && now - s.at < 10 * MINUTE) quietNew = false;
  // The guard has just told people about this outage, or has just ended it and ADD is starting.
  if (!silent && now - guardTold <= GUARD_FIRST) siteNew = false;
  if (!silent && now - latest_(guardAlerts_(st, now, false), 'r') < ADD_STARTS) siteNew = false;
  // A server that starts again answers from outside a little before its guard speaks, or after.
  // The guard gets two more runs, so that this is one email as well.
  if (siteOver && silent && now - s.back < 8 * MINUTE) return;

  if (siteNew || (quietNew && !siteOver)) {
    tell_(st, now, 'alert', siteNew ? '*add' : '*guard', problem_(st, now, silent, false));
    if (down && !s.told) s.told = now;
    markQuiet_(st, now, silent);
    st.mail = { at: now, n: 0 };
  } else if (siteOver) {
    // Not told and reported by the guard: the guard also tells when it is over.
    if (s.told || quietNew || latest_(guardAlerts_(st, now, false), 'a') < s.since - GUARD_FIRST) {
      const mail = back_(st, now, silent);
      if (quietNew) tell_(st, now, 'alert', '*guard', mail);
      else tell_(st, now, 'recovery', '*add', mail);
    }
    close_(st, '*add', now);
    Object.assign(s, { bad: 0, since: 0, sure: 0, told: 0, back: 0 });
    markQuiet_(st, now, silent);
    st.mail = { at: now, n: 0 };
  } else if (quietOver) {
    // While ADD is still down this is no news worth an email.
    if (!down) {
      tell_(st, now, 'recovery', '*guard', {
        subject: 'The guard on the server is reporting again',
        body: letter_([
          'The guard on the server is reporting again.\nIt was silent for ' + about_(st.quiet.from, st.sign),
          facts_(st, now),
          'Nothing to do.'
        ])
      });
    }
    markQuiet_(st, now, false);
  } else if ((down && s.told) || (silent && st.quiet.told)) {
    // The guard sends its own reminders. This one only comes when the guard has sent none lately.
    const last = Math.max(st.mail.at, guardTold + GUARD_FIRST);
    if (now - last < (st.mail.n ? REMIND_NEXT : REMIND_FIRST)) return;
    const mail = problem_(st, now, silent, true);
    // Not kept for later when it may not go out: the next run tries again with fresh facts.
    if (send_(st, now, mail.subject, mail.body, false)) return;
    st.mail = { at: now, n: st.mail.n + 1 };
    countAlert_(st, now);
  }
}

function markQuiet_(st, now, silent) {
  if (silent) {
    st.quiet = { told: st.quiet.told || now, from: st.sign };
  } else {
    st.quiet = { told: 0, from: 0 };
    close_(st, '*guard', now);
  }
}

/** The email about what is wrong right now. */
function problem_(st, now, silent, reminder) {
  const s = st.site;
  const down = isDown_(s);
  const all = SITES.every(function (site) { return s.why[site.key]; });
  const answers = SITES.some(function (site) { return /^answers/.test(s.why[site.key]); });
  const guardAt = latest_(guardAlerts_(st, now, true), 'a');
  const again = 'ADD is checked again every few minutes, and you get an email when it is back.';
  let subject, what, doing, todo;

  if (down && silent && all) {
    subject = 'The whole server looks down';
    what = 'Nothing on the server has answered since about ' + pkt_(s.since) + '.\n'
      + 'The attendance dashboard (ADD) cannot be reached from outside, and the guard on the server has '
      + 'stopped reporting. The server may be off or its internet may be down.';
    doing = 'Nothing can be repaired from outside. ' + again;
    todo = 'Ask someone in the server room to check now that the server'
      + (st.beat.host ? ' (' + st.beat.host + ')' : '') + ' is on and that its internet works. '
      + 'If it is on, do not restart it without asking the person who looks after it, because the dialysis '
      + 'job runs there too. After a restart the Windows user that runs ADD must sign in, or ADD stays off.';
  } else if (down) {
    subject = (all ? 'ADD' : 'Part of ADD') + ' cannot be reached from outside'
      + (silent ? ', and the guard is silent' : '');
    what = (all ? 'The' : 'Part of the') + ' attendance dashboard (ADD) has not been reachable from outside since '
      + 'about ' + pkt_(s.since) + '.';
    doing = (guardAt && !silent ? 'The guard on the server reported a problem at ' + pkt_(guardAt)
      + ' and repairs what it can. ' : '') + again;
    todo = 'Ask the person who looks after the server to check it now.';
    if (all && !answers && !s.okAt) {
      todo += ' ' + NEVER_REACHED;
    } else if (!answers && st.beat && !silent && !guardAt && !/problem:/i.test(st.beat.text)) {
      const expired = SITES.some(function (site) { return /certificate/.test(s.why[site.key]); });
      todo = 'Ask the network team to check the '
        + (expired ? 'security certificate' : 'internet line and the firewall')
        + ' now. The guard on the server has found no problem with ADD itself, so the cause is probably there.';
    }
  } else {
    subject = 'The guard on the server has gone silent';
    what = 'The guard on the server has not reported since ' + pkt_(st.sign) + '.\n'
      + (!s.bad && now - s.okAt < SILENT_AFTER
        ? 'ADD still answers from outside, so the server is on. The guard may have stopped, or the server '
          + 'cannot send messages out.'
        : 'The server may be off or its internet may be down.')
      + '\nUntil the guard is back, nobody is told about problems inside the server, such as memory, '
      + 'disks, backups and the dialysis job.';
    doing = 'ADD is still checked from outside, and you get an email when the guard reports again.';
    todo = reminder ? 'Ask the person who looks after the server to check it now.' : ASK_LATER;
  }
  return {
    subject: (reminder ? 'Reminder: ' : '') + subject,
    body: letter_([
      reminder ? 'This problem is still there. It started ' + lasting_(now - (down ? s.since : st.sign)) + ' ago.' : '',
      what,
      facts_(st, now),
      down && !silent ? guardSaid_(st) : '',
      'What is being done: ' + doing,
      'What you need to do: ' + todo
    ])
  };
}

/** The email that ADD is back, also when the outage was over before anyone was told. */
function back_(st, now, silent) {
  const s = st.site;
  return {
    subject: 'ADD is back' + (silent ? ', but the guard on the server is silent' : ''),
    body: letter_([
      'The attendance dashboard (ADD) can be reached from outside again.\nIt could not be reached for '
        + about_(s.since, s.back),
      facts_(st, now),
      silent ? 'What you need to do: ' + ASK_LATER : 'Nothing to do.'
    ])
  };
}

function about_(from, to) {
  return 'about ' + lasting_(to - from) + ', from ' + pkt_(from) + ' to ' + pkt_(to) + '.';
}

function guardSaid_(st) {
  return st.beat && st.beat.text ? 'The last report of the guard said: ' + st.beat.text : '';
}

function facts_(st, now) {
  return siteLines_(st.site.why) + '\n' + guardLine_(st, now);
}

function siteLines_(why) {
  return SITES.map(function (site) {
    return '- ' + site.name + ': ' + (why[site.key] === undefined ? 'not checked yet' : why[site.key] || 'works');
  }).join('\n');
}

function guardLine_(st, now) {
  return '- Guard on the server: ' + (!st.beat ? 'has never reported'
    : (isSilent_(st, now) ? 'silent since ' : 'works, last report at ') + pkt_(st.sign));
}


// ---- Sending -----------------------------------------------------------------------------------

/**
 * Emails something now, or keeps it for the next day when no more email may go out.
 * The first email about a new outage is never held back by the daily cap. An outage is not new when
 * the last email people got about it said "down", less than 3 hours ago: that way one problem that
 * comes and goes all day cannot use up what Google allows.
 */
function tell_(st, now, kind, id, mail) {
  const x = kind === 'alert' || kind === 'recovery' ? entry_(st, id) : null;
  let first = false;
  if (kind === 'alert') {
    first = !isOpen_(x, now) && !(x.mailed && now - x.mailed < REMIND_FIRST);
    x.a = now;
    countAlert_(st, now);
  }
  const problem = send_(st, now, mail.subject, mail.body, first);
  if (kind === 'recovery') x.r = now;
  if (x && !problem) x.mailed = kind === 'alert' ? now : 0;
  if (problem) {
    log_('Email kept for later: ' + problem);
    hold_(st, now, mail);
    st.heldFirst = st.heldFirst || first;
  }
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
    const subject = one ? mails[0].subject : mails.length + ' earlier messages, sent late';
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

/** What is known about one id: last alert, last recovery, and when people were last told "down". */
function entry_(st, id) {
  const x = st.ids.filter(function (y) { return y.id === id; })[0] || { id: id, a: 0, r: 0, mailed: 0 };
  st.ids = st.ids.filter(function (y) { return y !== x; }).concat(x).slice(-MAX_IDS);
  return x;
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

function load_() {
  return Object.assign({
    beat: null,                        // the last heartbeat: at, time, host, text
    sign: 0,                           // when the guard last sent anything
    // at: start of the last look; bad: bad looks in a row, the first from since to sure;
    // told: when people were told; back: when it answered again
    site: { at: 0, okAt: 0, bad: 0, since: 0, sure: 0, told: 0, back: 0, why: {} },
    quiet: { told: 0, from: 0 },       // the silence of the guard
    mail: { at: 0, n: 0 },             // last email about an open problem, and reminders since
    ids: [],
    alerts: [],
    sent: { day: '', n: 0 },
    held: [],                          // numbers of the emails waiting in HELD_1, HELD_2, ...
    heldFirst: false,                  // one of them is the first about an outage: no daily cap
    lastHeld: 0,
    dropped: 0,
    run: 0,                            // start of the run that is asking the sites
    time: { left: TIME_MAX_S, at: 0 }
  }, read_('STATE', {}));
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

/** Plain text: line breaks stay, other control characters go. */
function plain_(text) {
  return String(text || '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, '').trim();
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
