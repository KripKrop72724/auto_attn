import { normalizedStatus, terminalLinkNeedsAttention } from '../status'
import type { Device } from '../types'

// Same words as the public status page (public_status.py REASONS).
export const OFFLINE_REASONS: Record<string, { heading: string; sentence: string }> = {
  no_internet: { heading: 'No internet', sentence: 'The device may be switched off, or the internet at this place is not working.' },
  machine_not_responding: { heading: 'Machine not responding', sentence: 'The attendance machine may be switched off or its cable unplugged.' },
  machine_records_changed: { heading: 'Machine records changed', sentence: "The attendance machine's saved records have changed, for example after a reset, so it needs to be checked." },
  machine_settings_wrong: { heading: 'Wrong machine settings', sentence: "The attendance machine's password or settings do not match, so its attendance cannot be read." },
  machine_problem: { heading: 'Machine problem', sentence: 'The attendance machine is not giving its attendance properly, so it needs to be checked.' },
  not_set_up: { heading: 'Not set up yet', sentence: 'No attendance machine has been linked to this device yet.' },
  attendance_off: { heading: 'Attendance not switched on yet', sentence: 'The machine is connected, but its attendance is not taken in yet.' },
}

// These two are no outage: nothing was lost, the device is not in use yet.
export const notInUseYet = (reasonCode?: string | null) => reasonCode === 'not_set_up' || reasonCode === 'attendance_off'

// The server's plain sentences (problem_words.py) name places of the preview
// screens. These are the names of the live screens, one list for Fleet, the
// device window and Alerts. Longer entries come first.
const LIVE_NAMES: [string, string][] = [
  ['open Recover attendance › Unreadable records and press "Fix impossible times"', 'open Reconciliation › Recovery and use “Correct eligible terminal timestamps”'],
  ['After the next check-in on this machine, run Recover attendance for it', 'After the next check-in on this machine, open Reconciliation, choose this device and press “Reconcile now”'],
  ['Run Recover attendance for this machine', 'Open Reconciliation, choose this device and press “Reconcile now”'],
  ['until Recover attendance confirms them', 'until a reconciliation confirms them'],
  ['Open People for this machine › Old check-ins', 'Open Users for this device › Historical backlog'],
  ['Open People for this machine and correct the CNIC', 'Open Users for this device › Identity review and correct the CNIC'],
  ['Open the device, go to People and press "Refresh people list"', 'Open Users for this device and press “Sync from terminal”'],
  ['Open People for this machine', 'Open Users for this device'],
  ['enter it in People', 'enter it on the Users page'],
  ['press Try again on Software updates', 'open this update on the Firmware page and press “Retry same target” if it is offered'],
  ['try the update again on Software updates', 'open this update on the Firmware page and press “Retry same target” if it is offered'],
  ["this device's Activity", "this device's Live logs"],
  ['confirm the new machine in Tools › Advanced tools', 'open this device › Controls and use “Replace terminal binding”'],
  ['Press "See the records" to review them', 'Open Reconciliation › Source exceptions to review them'],
  ['Press "Check them" and mark each one as checked', 'Open Alerts, go down to “Attendance quarantine” and press Review on each record'],
  ['Open the attendance fix for this machine and continue or cancel it', 'Open Attendance › Release history and retry or cancel the job of this device'],
  ['then mark this problem as fixed', 'then resolve this alert'],
  ['Check-in phone messages', 'Phone notifications'],
  ['Open Attendance with the Problem filter', 'Open Attendance, choose “Refused or other problem”'],
  // Nobody at the place unplugs the ESP before IT has agreed to such a text.
  ['; try another socket', ''],
]

// The live screens say ESP, ADD and punch; the server's plain words say link box, the dashboard and check-in.
export const plainWords = (text?: string | null) =>
  LIVE_NAMES.reduce((value, [name, live]) => value.replaceAll(name, live), text || '')
    .replace(/\bsmall link box\b/gi, 'small ESP box').replace(/\blink boxes\b/gi, 'ESPs').replace(/\blink box\b/gi, 'ESP')
    .replace(/\bthe dashboard\b/gi, 'ADD')
    .replace(/\bcheck-ins\b/g, 'punches').replace(/\bCheck-ins\b/g, 'Punches')
    .replace(/\bcheck-in\b/g, 'punch').replace(/\bCheck-in\b/g, 'Punch')

/** The status page's reason for a device that is down now, or null. */
export function offlineReason(device: Device) {
  const answer = device.public_status
  if (device.is_spare || answer?.status !== 'offline' || !answer.reason_code) return null
  const offline = normalizedStatus(device.state).toUpperCase() === 'OFFLINE'
  // The line is open again: the device is reconnecting, so the old reason is over.
  if (offline && device.connected) return null
  // The status page waits a minute before it calls a device online again.
  const down = offline || terminalLinkNeedsAttention(device.terminal_link?.state) || notInUseYet(answer.reason_code)
  const words = OFFLINE_REASONS[answer.reason_code]
  return down && words ? { ...words, code: answer.reason_code, since: answer.since ?? null } : null
}
