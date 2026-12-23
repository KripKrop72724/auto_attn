import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api, ApiError, passwordRejected } from '../api'
import {
  Dialog, StillNeeded, buildMachinePreview, bulkDeletionConfirmation, confirmationMatches, dateTime,
  idempotency, reasonGap, statusPattern, terminalCommandStates, useToast, utf8Length, validateUserDraft,
  type HistoricalIdentityDialogState, type IdentityResolutionDialogState,
  type UserDialogState,
} from '../App'
import { Icon } from '../Icon'
import { cnicDigitsOf, cnicTooLong, formatCnic, typedCnicDigits } from '../lib/cnic'
import { humanizeStatus, plural } from '../status'
import type {
  Command, Device, DeviceUser, IdentityConflictReport, PastAttendanceChoice, UserCommandResponse, UserDeletionJob,
} from '../types'
import { PastAttendanceBlock } from './CnicChangePastAttendance'

// The 13 digits of the CNIC a person has now, or '' when the dashboard did not
// send them (an older server sends stars in their place).
function storedCnicDigits(user: Pick<DeviceUser, 'cnic' | 'cnic_masked'>) {
  const digits = cnicDigitsOf(user.cnic || user.cnic_masked)
  return digits.length === 13 ? digits : ''
}

// ADD drops a change when the machine does not come back in time (server:
// user_command_retry_seconds, 10 minutes for temporary access, 24 hours for
// deleting several people).
export function MachineAwayNote({ device, keeps }: { device: Device; keeps: string }) {
  if (device.connected && device.zkt?.online !== false) return null
  return <div className="message machine-away pattern-waiting"><Icon name="clock" /><span>{device.connected ? 'The machine does not answer.' : 'This machine is offline.'} ADD keeps trying for {keeps}, then it drops this change.</span></div>
}

// One note beside the buttons. A busy machine wins: it is why the button is grey.
function MachineNote({ device, keeps, blockedReason }: { device: Device; keeps: string; blockedReason: string }) {
  if (!blockedReason) return <MachineAwayNote device={device} keeps={keeps} />
  return <div className="message machine-away pattern-waiting" role="status"><Icon name="clock" /><span>{blockedReason}</span></div>
}

const waitingNotice = (command: Command) =>
  terminalCommandStates.has(command.status)
    // The first press had arrived although its answer was lost, and it has ended meanwhile.
    ? 'ADD already had this change. The box at the top of this page shows how it ended.'
    : ['WAITING_FOR_DEVICE', 'WAITING_FOR_ZKT'].includes(command.status) && command.expires_at
      ? `Saved in ADD, but not on the machine yet: it cannot be reached. ADD tries until ${dateTime(command.expires_at)}, then it drops this change.`
      : ''

// Plain words for the server's refusals. The server's own sentences stay as
// they are: the preview screens compare them word for word (words/people.ts).
const refusals: Array<[RegExp, string]> = [
  [/already has (an )?active (mutating )?command/, 'Another change is still being sent to this machine. Nothing was changed. Wait until it is finished, then press the button again.'],
  [/active (bulk )?user deletion job/, 'People are being deleted from this machine right now. Nothing was changed. Wait until that is finished, then press the button again.'],
  [/^An enrollment administrator lease is active|^Device already has active lease /, 'Somebody has temporary administrator access on this machine. Nothing was changed. Revoke it or wait until it ends, then press the button again.'],
  [/^This terminal is read-only \(/, 'People on this machine cannot be changed right now. The reason is shown at the top of the Users page.'],
]
const plainRefusal = (message: string) => refusals.find(([pattern]) => pattern.test(message))?.[1] || message

export function UserOperationDialog({
  state,
  device,
  blockedReason = '',
  onClose,
  onCommand,
  onStale,
  toast,
}: {
  state: Exclude<UserDialogState, null>
  device: Device
  /** Why ADD would refuse this change right now. The button stays grey while it is set. */
  blockedReason?: string
  onClose: () => void
  onCommand: (command: Command) => void
  // The person was changed meanwhile: read the list again, so the next opening has the new version.
  onStale?: () => void
  toast: ReturnType<typeof useToast>
}) {
  const user = state.mode === 'create' ? null : state.user
  // A suspect CNIC suffix stays out of the name: the CNIC is appended once, within 24 bytes.
  const suspectName = Boolean(state.mode === 'edit' && user?.cnic_format_suspect && !user.cnic_available)
  const [displayName, setDisplayName] = useState(
    (suspectName && user?.suggested_display_name) || user?.display_name || '',
  )
  const [cnic, setCnic] = useState('')
  // What happens to the punches saved under the old CNIC when it is replaced.
  const [pastAttendance, setPastAttendance] = useState<PastAttendanceChoice>('UPDATE')
  // A typed CNIC the dashboard said is the one already saved: no CNIC change, so no choice is sent for it.
  const [unchangedCnic, setUnchangedCnic] = useState('')
  // The question about past attendance (or the line that there is nothing to correct) is on the form.
  const [asked, setAsked] = useState(false)
  // The new CNIC whose question was brought into view by a first press.
  const questionShown = useRef({ cnic: '', at: 0 })
  // The unparsed name's "-S" marker never set the flag; keep it rather than drop it with the suffix.
  const [shiftWorker, setShiftWorker] = useState(user?.shift_worker || Boolean(suspectName && user?.suggested_shift_worker))
  const [privilege, setPrivilege] = useState<0 | 14>(user?.privilege || 0)
  const [userIdOverride, setUserIdOverride] = useState('')
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [elevationReason, setElevationReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({})
  const request = useRef<{ content: string; key: string } | null>(null)
  const conflictRequiresCnic = Boolean(
    state.mode === 'edit' && user?.identity_conflict_code && !user.identity_conflict_resolved,
  )
  const missingCnicRequiresCnic = Boolean(
    state.mode === 'edit' && user && !user.cnic_available,
  )
  const editRequiresCnic = conflictRequiresCnic || missingCnicRequiresCnic
  // Only a person who already has a CNIC has past attendance under an old one.
  const replacesStoredCnic = Boolean(state.mode === 'edit' && user?.cnic_available)
  const permanentElevation = state.mode === 'edit' && user?.privilege !== 14 && privilege === 14
  const elevationConfirmation = user ? `ELEVATE ${user.user_id} ON ${device.display_name}` : ''
  const nameByteLimit = Number(device.zkt?.capabilities.name_bytes || 24)
  // While no new CNIC is typed the saved one is kept. Build the preview from
  // the current name and shift choice with its 13 digits (never the dashed
  // form: the terminal name holds the digits only), so it is the exact name
  // the terminal will get, shortened exactly as the server will.
  const storedCnic = user?.cnic_available ? storedCnicDigits(user) : ''
  // Shown as text beside the CNIC field. The field itself stays empty:
  // anything typed in it replaces the CNIC.
  const currentCnic = state.mode === 'edit' && user?.cnic_available ? formatCnic(user.cnic_masked || user.cnic) : ''
  const preview = cnicTooLong(cnic) ? 'Enter exactly 13 digits to see the terminal name.' : cnic
    ? buildMachinePreview(displayName, cnic, shiftWorker, nameByteLimit)
    : editRequiresCnic
      ? 'Enter the verified CNIC to generate a safe terminal preview.'
      : storedCnic
        ? buildMachinePreview(displayName, storedCnic, shiftWorker, nameByteLimit)
        : user?.machine_name_preview || (user ? 'The stored CNIC is kept.' : 'Enter the 13-digit CNIC to see the terminal name.')
  const previewBuilt = !cnicTooLong(cnic) && Boolean(cnic || (!editRequiresCnic && storedCnic))
  const nameShortened = previewBuilt && !preview.startsWith(`${displayName.trim().replace(/\s+/g, ' ')}-`)
  const hasEditChange = Boolean(
    user && (
      displayName.trim() !== user.display_name ||
      shiftWorker !== user.shift_worker ||
      privilege !== user.privilege ||
      Boolean(cnic)
    ),
  )
  // Only when the CNIC is really being replaced: not for a first CNIC, and not
  // when the CNIC typed is the one already saved. This save also decides about
  // the punches under the old CNIC, so it waits for the question about them.
  const movesPunches = replacesStoredCnic && /^\d{13}$/.test(cnic) && cnic !== unchangedCnic
  const canSubmit = !busy && !blockedReason && Boolean(password) && (!movesPunches || asked) && (
    state.mode === 'create'
      ? Boolean(displayName.trim()) && /^\d{13}$/.test(cnic) && (!userIdOverride || /^\d+$/.test(userIdOverride))
      : state.mode === 'edit'
        ? hasEditChange && Boolean(displayName.trim()) && (!cnic || /^\d{13}$/.test(cnic)) && (!editRequiresCnic || /^\d{13}$/.test(cnic)) && (!permanentElevation || (elevationReason.trim().length >= 10 && confirmation.trim() === elevationConfirmation))
        : state.mode === 'delete'
          ? confirmationMatches(confirmation, state.user)
          : true
  )
  // The note about a busy machine already gives the reason, so nothing is said twice.
  const writesUser = state.mode === 'create' || state.mode === 'edit'
  const stillNeeded = busy || canSubmit || blockedReason ? [] : [
    writesUser && !displayName.trim() && 'Type the full name.',
    writesUser && cnicTooLong(cnic) && 'The CNIC has too many digits.',
    writesUser && cnic.length > 0 && cnic.length < 13 && `The CNIC has ${cnic.length} of 13 digits.`,
    (state.mode === 'create' || editRequiresCnic) && !cnic && 'Type the 13-digit CNIC.',
    movesPunches && !asked && 'Checking the new CNIC…',
    state.mode === 'edit' && !hasEditChange && 'Nothing is changed yet.',
    permanentElevation && reasonGap(elevationReason),
    permanentElevation && confirmation.trim() !== elevationConfirmation && `Type ${elevationConfirmation} exactly as shown.`,
    state.mode === 'delete' && !confirmationMatches(confirmation, state.user) && (confirmation.trim()
      ? 'This does not match yet. Type it exactly as shown, with the same capital letters.'
      : `Type ${state.user.display_name ? 'the name or the user ID' : 'the user ID'} exactly as shown.`),
    !password && 'Type the administrator password.',
  ]

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    // The second press of a double click must not save: nobody has read the question yet.
    if (movesPunches && questionShown.current.cnic === cnic && performance.now() - questionShown.current.at < 600) return
    setError('')
    setFieldErrors({})
    if (state.mode === 'create') {
      const validation = validateUserDraft({ displayName, cnic, password, userIdOverride })
      if (validation) return setError(validation)
    } else if (state.mode === 'edit' && !displayName.trim()) {
      return setError('Full name is required.')
    } else if (state.mode === 'edit' && editRequiresCnic && !cnic) {
      return setError(conflictRequiresCnic ? 'A replacement CNIC is required to resolve this identity conflict.' : 'A verified CNIC is required for this employee.')
    } else if (state.mode === 'edit' && cnic && !/^\d{13}$/.test(cnic)) {
      return setError('CNIC must contain exactly 13 digits.')
    } else if (!password) {
      return setError('Password confirmation is required.')
    } else if (permanentElevation && elevationReason.trim().length < 10) {
      return setError('Record a reason of at least 10 characters for permanent administrator elevation.')
    } else if (permanentElevation && confirmation.trim() !== elevationConfirmation) {
      return setError(`Type ${elevationConfirmation} exactly to elevate this user permanently.`)
    } else if (state.mode === 'delete' && !confirmationMatches(confirmation, state.user)) {
      return setError('Type the exact full name or user ID to confirm deletion.')
    }
    if (movesPunches && questionShown.current.cnic !== cnic) {
      const question = event.currentTarget.querySelector('.cnic-change-choices')
      const place = question?.getBoundingClientRect()
      const bar = event.currentTarget.querySelector('.dialog-actions')?.getBoundingClientRect()
      // Not seen yet: it is still below the button bar. Show it first; the next press saves.
      if (question && place && bar && (place.top + place.bottom) / 2 > bar.top) {
        questionShown.current = { cnic, at: performance.now() }
        // After the message below is drawn: a new message moves the window to itself.
        window.requestAnimationFrame(() => question.scrollIntoView?.({ block: 'center' }))
        return setError('Check the answer about past attendance above. Then press Confirm operation again.')
      }
    }
    // Pressing again with the same content after a lost answer is the same request: the server gives the first one back.
    const content = JSON.stringify([state.mode, user?.user_key, displayName.trim(), cnic, shiftWorker, userIdOverride, privilege, pastAttendance, elevationReason.trim()])
    if (request.current?.content !== content) request.current = { content, key: idempotency(`${state.mode}-user`) }
    const idempotencyKey = request.current.key
    setBusy(true)
    try {
      if (state.mode === 'create') {
        const response = await api<UserCommandResponse>(`/api/v2/devices/${device.connector_id}/users`, {
          method: 'POST',
          body: JSON.stringify({
            display_name: displayName.trim(),
            cnic,
            shift_worker: shiftWorker,
            user_id_override: userIdOverride || null,
            password,
            idempotency_key: idempotencyKey,
          }),
        })
        onCommand(response.command)
        toast.notice(waitingNotice(response.command) || `${response.user.display_name} (User ID ${response.user.user_id}) is saved in ADD. The name appears in this list when the machine confirms it.`)
      } else if (state.mode === 'edit') {
        const response = await api<UserCommandResponse>(
          `/api/v2/devices/${device.connector_id}/users/${state.user.user_key}`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              display_name: displayName.trim(),
              ...(cnic ? { cnic } : {}),
              ...(movesPunches ? { past_attendance: pastAttendance } : {}),
              shift_worker: shiftWorker,
              privilege,
              ...(permanentElevation ? {
                reason: elevationReason.trim(),
                typed_confirmation: confirmation.trim(),
              } : {}),
              expected_version: state.user.row_version,
              password,
              idempotency_key: idempotencyKey,
            }),
          },
        )
        onCommand(response.command)
        toast.notice(waitingNotice(response.command) || `The change is being sent to the machine. ${!movesPunches
          ? 'It shows here when the machine confirms it.'
          : pastAttendance === 'KEEP'
            ? 'When the machine confirms the new CNIC, only new punches use it. The old punches stay as they are.'
            : 'When the machine confirms the new CNIC, any past punches move to it too. Progress shows at the top of this page.'}`)
      } else if (state.mode === 'delete') {
        const response = await api<UserCommandResponse>(
          `/api/v2/devices/${device.connector_id}/users/${state.user.user_key}`,
          {
            method: 'DELETE',
            body: JSON.stringify({
              expected_version: state.user.row_version,
              typed_confirmation: confirmation,
              password,
              idempotency_key: idempotencyKey,
            }),
          },
        )
        onCommand(response.command)
        toast.notice(waitingNotice(response.command) || 'Saved. The user leaves this list when the machine confirms the deletion. Attendance stays saved.')
      } else {
        const response = await api<{ command: Command }>(`/api/v1/devices/${device.connector_id}/admin-leases`, {
          method: 'POST',
          body: JSON.stringify({
            uid: state.user.uid,
            user_id: state.user.user_id,
            password,
            idempotency_key: idempotency('enrollment-lease'),
          }),
        })
        onCommand(response.command)
        toast.notice(waitingNotice(response.command) || 'Saved. The access starts when the machine confirms it and ends by itself after 10 minutes.')
      }
      onClose()
    } catch (reason) {
      if (passwordRejected(reason)) setPassword('')
      if (reason instanceof ApiError) setFieldErrors(reason.fieldErrors)
      const changedMeanwhile = reason instanceof ApiError && reason.status === 409 && reason.message.startsWith('User changed since it was loaded')
      if (changedMeanwhile) onStale?.()
      setError(changedMeanwhile
        ? 'This person was changed in the meantime. Nothing was sent. Close this window and open it again.'
        : reason instanceof Error ? plainRefusal(reason.message) : 'The operation could not be queued.')
    } finally {
      setBusy(false)
    }
  }

  const copy = {
    create: ['Add user to selected terminal', 'For this machine only.'],
    edit: ['Edit device user', 'Every change is checked after saving.'],
    delete: ['Delete user from terminal', 'Removes the user. Punches and history stay.'],
    lease: ['Grant enrollment access', 'The selected regular user becomes administrator for 10 minutes, then reverts automatically.'],
  } as const
  const [title, description] = copy[state.mode]
  return (
    <Dialog titleId="user-operation-title" title={title} description={state.mode === 'lease' ? description : `${device.display_name} · ${description}`} onClose={() => { if (!busy) onClose() }}>
      <form className="dialog-body" onSubmit={submit}>
        {state.mode === 'delete' && device.firmware_family === 'hikvision' && <p className="info-copy">{device.zkt?.capabilities.delete_all_credentials === true
          ? 'Deletes the entire terminal profile, including all enrolled fingerprints, PIN/password, cards, and faces. Those credentials will no longer authenticate this user. Attendance and identity history are retained.'
          : 'This connector has older firmware that restricts deletion of enrolled fingerprints or cards. Update the Hikvision connector firmware to delete the entire profile and its credentials.'}</p>}
        {(state.mode === 'create' || state.mode === 'edit') && (
          <>
            {suspectName && user && <div className="message pattern-waiting" role="note"><Icon name="alert" /><span>The terminal name “{user.display_name}” contains a CNIC in a format ADD cannot use, so this employee's punches are held. ADD never uses those digits. Confirm the CNIC with HR and enter it below; the name is kept as “{user.suggested_display_name || user.display_name}” so the terminal's {nameByteLimit}-byte name holds the full CNIC.</span></div>}
            <div className="form-grid">
              <label>Full canonical name<input value={displayName} onChange={(event) => setDisplayName(event.target.value)} maxLength={255} aria-invalid={Boolean(fieldErrors.display_name)} />{fieldErrors.display_name?.[0] && <small className="field-error">{fieldErrors.display_name[0]}</small>}</label>
              <label><span className="cnic-box-name">{state.mode === 'edit' ? conflictRequiresCnic ? 'Replacement CNIC (required to resolve conflict)' : missingCnicRequiresCnic ? 'Replacement CNIC (required for missing CNIC)' : 'Replacement CNIC (leave blank to preserve)' : 'CNIC'}</span><input inputMode="numeric" autoComplete="off" value={cnic} onChange={(event) => setCnic(typedCnicDigits(event.target.value))} placeholder="13 digits" required={editRequiresCnic} aria-invalid={Boolean(fieldErrors.cnic || cnicTooLong(cnic))} />{cnicTooLong(cnic) && <small className="field-error">{cnicTooLong(cnic)}</small>}{missingCnicRequiresCnic && <small>This person has no CNIC yet. Type the CNIC from the ID card.</small>}{currentCnic && <small>Current CNIC <code>{currentCnic}</code></small>}{fieldErrors.cnic?.[0] && <small className="field-error">{fieldErrors.cnic[0]}</small>}</label>
              {state.mode === 'create' && <label>Employee/user ID override (optional)<input inputMode="numeric" value={userIdOverride} onChange={(event) => setUserIdOverride(event.target.value.replace(/\D/g, '').slice(0, device.firmware_family === 'hikvision' ? 32 : 24))} aria-invalid={Boolean(fieldErrors.user_id_override)} /><small>Leave empty and ADD gives the next free number.</small>{fieldErrors.user_id_override?.[0] && <small className="field-error">{fieldErrors.user_id_override[0]}</small>}</label>}
              {state.mode === 'edit' && <label>Terminal role<select value={privilege} disabled={device.firmware_family === 'hikvision' && device.zkt?.capabilities.user_role_write === false} onChange={(event) => { setPrivilege(Number(event.target.value) as 0 | 14); setConfirmation(''); setElevationReason('') }}><option value={0}>Regular user</option><option value={14}>Permanent administrator</option></select><small>{device.firmware_family === 'hikvision' ? device.zkt?.capabilities.user_role_write === false ? 'Administrator-role changes are disabled for this terminal.' : 'Changes local terminal administrator access. Enrollment access is not available on Hikvision.' : 'To enroll fingerprints, better use “Enrollment access”: it ends by itself after 10 minutes.'}</small></label>}
            </div>
            <label className="check-field"><input type="checkbox" checked={shiftWorker} onChange={(event) => setShiftWorker(event.target.checked)} /><span><strong>Shift worker</strong><small>Tick for people who work in shifts. Adds -S- to the name on the terminal.</small></span></label>
            <div className="preview-box"><span>Exact terminal name preview</span><code>{preview}</code><small>{previewBuilt ? `${utf8Length(preview)} of ${nameByteLimit} places used${cnic ? '' : ' · stored CNIC kept'}${nameShortened ? ' · after the next sync only this short name stays' : ''}` : editRequiresCnic ? 'Verified CNIC is required before this update can be queued.' : user && !cnic ? 'Stored CNIC kept.' : 'The terminal name ends with the CNIC.'}</small></div>
            {replacesStoredCnic && user && <PastAttendanceBlock connectorId={device.connector_id} userKey={user.user_key} cnic={cnic} savedCnic={user.cnic || user.cnic_masked} value={pastAttendance} onChange={setPastAttendance} onUnchanged={setUnchangedCnic} onAsked={setAsked} />}
          </>
        )}
        {state.mode === 'delete' && (
          <div className="destructive-copy pattern-blocked">
            <Icon name="trash" />
            <div><h3>{state.user.display_name || 'No name on the terminal'}</h3><p>UID {state.user.uid} · User ID {state.user.user_id}</p><p>ADD and terminal attendance records will not be deleted.</p></div>
          </div>
        )}
        {state.mode === 'lease' && (
          <div className="info-copy pattern-waiting"><Icon name="clock" /><div><h3>10-minute automatic lease</h3><p>Enrollment access: {state.user.display_name || 'No name on the terminal'} becomes administrator only on {device.display_name}. The access ends by itself after 10 minutes, even if ADD is offline.</p></div></div>
        )}
        {permanentElevation && <section className="permanent-elevation pattern-blocked"><div className="info-copy pattern-blocked"><Icon name="alert" /><div><h3>Permanent administrator elevation</h3><p>This does not expire automatically. Use it only when the 10-minute “Enrollment access” is not enough.</p></div></div><label>Audited elevation reason<textarea value={elevationReason} onChange={(event) => setElevationReason(event.target.value)} maxLength={500} rows={3} /></label><label>Type “{elevationConfirmation}”<input value={confirmation} onChange={(event) => setConfirmation(event.target.value)} autoComplete="off" autoCapitalize="characters" autoCorrect="off" spellCheck={false} /></label></section>}
        {state.mode === 'delete' && <label>{state.user.display_name ? `Type “${state.user.display_name}” or “${state.user.user_id}”` : `Type “${state.user.user_id}”`}<input value={confirmation} onChange={(event) => setConfirmation(event.target.value)} autoComplete="off" autoCapitalize="words" autoCorrect="off" spellCheck={false} /></label>}
        <label>Confirm administrator password<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
        {error && <div className="message pattern-blocked" role="alert"><Icon name="alert" />{error}</div>}
        <footer className="dialog-actions">
          <StillNeeded list={stillNeeded} />
          <MachineNote device={device} keeps={state.mode === 'lease' ? '10 minutes' : '30 minutes'} blockedReason={blockedReason} />
          <button className="button secondary" type="button" disabled={busy} onClick={onClose}>Cancel</button>
          <button className={`button ${state.mode === 'delete' ? 'destructive' : 'primary'}`} disabled={!canSubmit}>{busy ? 'Queuing…' : state.mode === 'delete' ? 'Delete user safely' : state.mode === 'lease' ? 'Grant 10-minute access' : 'Confirm operation'}</button>
        </footer>
      </form>
    </Dialog>
  )
}

export function IdentityResolutionDialog({
  state,
  device,
  onClose,
  onComplete,
  toast,
}: {
  state: Exclude<IdentityResolutionDialogState, null>
  device: Device
  onClose: () => void
  onComplete: (report: IdentityConflictReport) => void
  toast: ReturnType<typeof useToast>
}) {
  const resolving = state.mode === 'resolve'
  const expectedConfirmation = resolving ? 'SAME EMPLOYEE' : 'REVOKE RESOLUTION'
  const [reason, setReason] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError('')
    if (reason.trim().length < 10) return setError('Record a reason of at least 10 characters.')
    if (confirmation.trim() !== expectedConfirmation) {
      return setError(`Type ${expectedConfirmation} exactly to continue.`)
    }
    if (!password) return setError('Password confirmation is required.')
    setBusy(true)
    try {
      const path = resolving
        ? `/api/v2/devices/${device.connector_id}/identity-conflicts/resolve`
        : `/api/v2/devices/${device.connector_id}/identity-conflicts/${state.group.resolution_id}/revoke`
      const body = resolving
        ? {
            group_token: state.group.group_token,
            members: state.group.members.map((member) => ({
              user_key: member.user_key,
              expected_version: member.row_version,
            })),
            reason: reason.trim(),
            typed_confirmation: expectedConfirmation,
            password,
            idempotency_key: idempotency('identity-resolution'),
          }
        : {
            reason: reason.trim(),
            typed_confirmation: expectedConfirmation,
            password,
          }
      const response = await api<{ report: IdentityConflictReport }>(path, {
        method: 'POST',
        body: JSON.stringify(body),
      })
      onComplete(response.report)
      toast.notice(
        resolving
          ? 'Same-employee alias approved. No terminal user or attendance row was changed.'
          : 'Identity resolution revoked. New punches return to identity quarantine.',
      )
      onClose()
    } catch (reasonValue) {
      if (passwordRejected(reasonValue)) setPassword('')
      setError(reasonValue instanceof Error ? reasonValue.message : 'Resolution could not be saved.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      titleId="identity-resolution-title"
      title={resolving ? 'Verify same employee' : 'Revoke identity resolution'}
      description={`${device.display_name} · ${
        resolving
          ? 'Approve only if this is one person.'
          : 'Undo an approval that was wrong.'
      }`}
      onClose={() => { if (!busy) onClose() }}
    >
      <form className="dialog-body" onSubmit={submit}>
        <div className={resolving ? 'info-copy pattern-waiting' : 'destructive-copy pattern-blocked'}>
          <Icon name={resolving ? 'shield' : 'alert'} />
          <div>
            <h3>{formatCnic(state.group.cnic_masked) ? `CNIC ${formatCnic(state.group.cnic_masked)}` : 'Same-CNIC group'}</h3>
            <p>{state.group.members.map((member) => `${member.display_name} · User ${member.user_id}`).join(' | ')}</p>
            <p>No ZKT user, fingerprint template, UID, or attendance event is merged, deleted, or rewritten.</p>
          </div>
        </div>
        <label>Audit reason<textarea value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} rows={3} /></label>
        <label>Type “{expectedConfirmation}”<input value={confirmation} onChange={(event) => setConfirmation(event.target.value)} autoComplete="off" autoCapitalize="characters" autoCorrect="off" spellCheck={false} /></label>
        <label>Confirm administrator password<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
        {error && <div className="message pattern-blocked" role="alert"><Icon name="alert" />{error}</div>}
        <footer className="dialog-actions">
          <button className="button secondary" type="button" disabled={busy} onClick={onClose}>Cancel</button>
          <button className={`button ${resolving ? 'primary' : 'destructive'}`} disabled={busy}>{busy ? 'Saving…' : resolving ? 'Approve same employee' : 'Revoke resolution'}</button>
        </footer>
      </form>
    </Dialog>
  )
}

export function HistoricalIdentityResolutionDialog({
  state,
  device,
  onClose,
  onComplete,
  toast,
  simple = false,
}: {
  simple?: boolean
  state: Exclude<HistoricalIdentityDialogState, null>
  device: Device
  onClose: () => void
  onComplete: () => Promise<void>
  toast: Pick<ReturnType<typeof useToast>, 'notice' | 'error'>
}) {
  const candidate = state.candidate
  const requestKey = useRef(idempotency('historical-identity-repair'))
  const [cnic, setCnic] = useState('')
  const [employeeId, setEmployeeId] = useState('')
  const [serviceNumber, setServiceNumber] = useState(candidate.user_id)
  // ADD's own words for "no name known" are not a name: HR's name must be typed.
  const [employeeName, setEmployeeName] = useState(candidate.display_name === 'Unknown historical user' ? '' : candidate.display_name)
  const [zoneCode, setZoneCode] = useState(device.zone_id)
  const [reason, setReason] = useState('')
  const [verified, setVerified] = useState(false)
  const [confirmation, setConfirmation] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const currentIdentityEvidence =
    candidate.resolution_path === 'CURRENT_IDENTITY_EVIDENCE'
  const expectedConfirmation = currentIdentityEvidence
    ? `${candidate.user_id} -> CURRENT ${candidate.user_id}`
    : `${candidate.user_id} -> HR ${employeeId}`

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError('')
    if (!/^\d{13}$/.test(cnic)) return setError(`${simple ? 'Verified CNIC' : 'Authoritative CNIC'} must contain exactly 13 digits.`)
    if (!currentIdentityEvidence) {
      if (!/^\d+$/.test(employeeId)) return setError('HR employee ID is required.')
      if (!serviceNumber) return setError('HR service number is required.')
      if (!/^[A-Za-z0-9._-]+$/.test(serviceNumber)) {
        return setError('HR service number may only contain letters, digits, dot, dash and underscore.')
      }
    }
    if (!employeeName.trim()) return setError(`${currentIdentityEvidence ? 'Authoritative employee name' : 'HR employee name'} is required.`)
    if (reason.trim().length < 10) return setError('Record an audit reason of at least 10 characters.')
    if (simple ? !verified : confirmation.trim() !== expectedConfirmation) {
      return setError(simple ? 'Confirm that you verified these employee details.' : `Type ${expectedConfirmation} exactly to continue.`)
    }
    if (!password) return setError('Password confirmation is required.')
    if (
      candidate.source_kind === 'EVENT_GROUP' &&
      !candidate.group_token
    ) {
      return setError('The exact historical event cohort is incomplete. Refresh and retry.')
    }
    if (
      currentIdentityEvidence &&
      (!candidate.active_user_key || candidate.active_user_row_version == null)
    ) {
      return setError('The current terminal identity changed or is incomplete. Refresh and retry.')
    }
    if (
      candidate.source_kind !== 'EVENT_GROUP' &&
      (!candidate.source_user_key || candidate.row_version == null)
    ) {
      return setError('The historical terminal user is incomplete. Refresh and retry.')
    }
    setBusy(true)
    try {
      const eventGroup = candidate.source_kind === 'EVENT_GROUP'
      const endpoint = currentIdentityEvidence
        ? 'resolve-current-identity'
        : eventGroup
          ? 'resolve-event-group'
          : 'resolve'
      await api<{ repaired_events: number }>(
        `/api/v2/devices/${device.connector_id}/historical-identities/${endpoint}`,
        {
          method: 'POST',
          body: JSON.stringify({
            ...(currentIdentityEvidence
              ? {
                  group_token: candidate.group_token,
                  source_user_id: candidate.user_id,
                  source_uid: candidate.uid,
                  target_user_key: candidate.active_user_key,
                  expected_version: candidate.active_user_row_version,
                  verified_employee_name: employeeName.trim(),
                }
              : eventGroup
              ? {
                  group_token: candidate.group_token,
                  source_user_id: candidate.user_id,
                  source_uid: candidate.uid,
                }
              : {
                  source_user_key: candidate.source_user_key,
                  expected_version: candidate.row_version,
                }),
            source_cnic: cnic,
            ...(!currentIdentityEvidence
              ? {
                  directory_employee_id: employeeId,
                  directory_service_number: serviceNumber,
                  directory_employee_name: employeeName.trim(),
                  directory_zone_code: zoneCode.trim() || null,
                }
              : {}),
            reason: reason.trim(),
            typed_confirmation: simple ? expectedConfirmation : confirmation.trim(),
            password,
            idempotency_key: requestKey.current,
          }),
        },
      )
      toast.notice(currentIdentityEvidence
        ? 'Saved. These punches now wait for your approval: Attendance, Needs review, Force release attendance.'
        : 'HR details saved. The punches stay held until you send them by hand on the Attendance page.')
      onClose()
      // It is saved: nobody waits here until the lists behind the window are loaded again.
      void onComplete()
    } catch (reasonValue) {
      if (passwordRejected(reasonValue)) setPassword('')
      setError(
        reasonValue instanceof Error
          ? reasonValue.message
          : 'Historical identity evidence could not be saved.',
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      titleId="historical-identity-resolution-title"
      title={simple ? 'Verify employee details' : currentIdentityEvidence ? 'Verify preserved cohort against current identity' : 'Enter verified HR identity evidence'}
      description={simple ? 'Save verified employee evidence. Held attendance requires a separate Force release approval.' : currentIdentityEvidence
        ? 'Confirm that these old punches belong to the person who has this user ID on the machine now. After you save, they wait for your approval: Attendance, Needs review, Force release attendance.'
        : 'Use only details that HR confirmed. After you save, the punches stay held until you send them by hand on the Attendance page.'}
      onClose={() => { if (!busy) onClose() }}
    >
      <form className="dialog-body" onSubmit={submit}>
        <div className="info-copy pattern-waiting">
          <Icon name="shield" />
          <div>
            <h3>{candidate.display_name}</h3>
            <p>Employee number {candidate.user_id} · {device.display_name}</p>
            <p>{plural(candidate.event_count, 'preserved event')} from {dateTime(candidate.first_event_at)} to {dateTime(candidate.last_event_at)}.</p>
          </div>
        </div>
        <div className="form-grid">
          <label>{simple ? 'Verified CNIC' : 'Authoritative CNIC'}<input inputMode="numeric" autoComplete="off" value={cnic} onChange={(event) => setCnic(typedCnicDigits(event.target.value))} placeholder="13 digits" />{cnicTooLong(cnic) && <small className="field-error">{cnicTooLong(cnic)}</small>}</label>
          {!currentIdentityEvidence && <label>HR employee ID<input inputMode="numeric" value={employeeId} onChange={(event) => setEmployeeId(event.target.value.replace(/\D/g, '').slice(0, 32))} /></label>}
          {!currentIdentityEvidence && <label>HR service number<input value={serviceNumber} onChange={(event) => setServiceNumber(event.target.value.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64))} /></label>}
          <label>{currentIdentityEvidence ? 'Authoritative employee name' : 'HR employee name'}<input value={employeeName} onChange={(event) => setEmployeeName(event.target.value)} maxLength={255} /></label>
          {!currentIdentityEvidence && <label>HR zone code<input value={zoneCode} onChange={(event) => setZoneCode(event.target.value)} maxLength={64} /></label>}
        </div>
        <div className="message pattern-blocked" role="note">
          <Icon name="alert" />
          {currentIdentityEvidence
            ? 'Use the verified employee record. ADD checks that these punches belong to this employee on this device.'
            : 'Do not infer or guess a CNIC. The terminal service number and employee name must match the authoritative HR record.'}
        </div>
        <label>{simple ? 'How did you verify this?' : 'Audit reason'}<textarea value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} rows={3} /></label>
        <label>{simple ? <><input type="checkbox" checked={verified} onChange={event => setVerified(event.target.checked)} /> I verified these details belong to the person who made these punches.</> : <>{currentIdentityEvidence || employeeId ? `Type “${expectedConfirmation}”` : 'Confirmation text (it appears here when you have filled in the HR employee ID)'}<input value={confirmation} onChange={(event) => setConfirmation(event.target.value)} autoComplete="off" autoCapitalize="characters" autoCorrect="off" spellCheck={false} /></>}</label>
        <label>Confirm administrator password<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
        {error && <div className="message pattern-blocked" role="alert"><Icon name="alert" />{error}</div>}
        <footer className="dialog-actions">
          <button className="button secondary" type="button" disabled={busy} onClick={onClose}>Cancel</button>
          <button className="button primary" disabled={busy}>{busy ? 'Saving evidence…' : currentIdentityEvidence ? 'Verify and save identity evidence' : 'Save verified HR evidence'}</button>
        </footer>
      </form>
    </Dialog>
  )
}

export function BulkDeletionDialog({
  users,
  device,
  blockedReason = '',
  onRevalidate,
  onClose,
  onCreated,
}: {
  users: DeviceUser[]
  device: Device
  /** Why ADD would refuse the deletion right now. The button stays grey while it is set. */
  blockedReason?: string
  onRevalidate: () => Promise<{ users: DeviceUser[]; changed: boolean }>
  onClose: () => void
  onCreated: (job: UserDeletionJob) => void
}) {
  const expectedConfirmation = bulkDeletionConfirmation(users.length, device.display_name)
  const [reason, setReason] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError('')
    if (reason.trim().length < 10) return setError('Record a reason of at least 10 characters.')
    if (confirmation.trim() !== expectedConfirmation) {
      return setError(`Type ${expectedConfirmation} exactly to continue.`)
    }
    if (!password) return setError('Password confirmation is required.')
    setBusy(true)
    try {
      const validation = await onRevalidate()
      if (validation.changed) {
        setError(validation.users.length
          ? 'The selected users changed while this confirmation was open. Review the refreshed selection and type the updated confirmation before retrying.'
          : 'None of the selected users remain eligible for deletion. Nothing was deleted.')
        return
      }
      const response = await api<{ job: UserDeletionJob }>(
        `/api/v2/devices/${device.connector_id}/user-deletion-jobs`,
        {
          method: 'POST',
          body: JSON.stringify({
            targets: validation.users.map((user) => ({
              user_key: user.user_key,
              expected_version: user.row_version,
            })),
            reason: reason.trim(),
            typed_confirmation: confirmation.trim(),
            password,
            idempotency_key: idempotency('bulk-delete-users'),
          }),
        },
      )
      onCreated(response.job)
      onClose()
    } catch (reasonValue) {
      if (passwordRejected(reasonValue)) setPassword('')
      setError(
        reasonValue instanceof Error
          ? plainRefusal(reasonValue.message)
          : 'The bulk deletion job could not be created.',
      )
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      titleId="bulk-user-deletion-title"
      title={`Delete ${users.length} terminal user${users.length === 1 ? '' : 's'}`}
      description="ADD will process one user at a time and stop advancing if terminal verification is unsafe."
      onClose={() => { if (!busy) onClose() }}
      className="bulk-deletion-dialog"
    >
      <form className="dialog-body" onSubmit={submit}>
        <div className="destructive-copy pattern-blocked">
          <Icon name="trash" />
          <div>
            <h3>{device.display_name}</h3>
            <ul className="bulk-deletion-people" tabIndex={0} aria-label="People to delete">
              {users.map((user) => (
                <li key={user.user_key}>
                  <strong>{user.display_name || 'No name on the terminal'}</strong>
                  <span>User {user.user_id}</span>
                  <span>{formatCnic(user.cnic_masked) || 'No CNIC'}</span>
                </li>
              ))}
            </ul>
            <p>User records are removed from the ZKT. Attendance and ADD identity history remain preserved.</p>
          </div>
        </div>
        <label>Audit reason<textarea value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} rows={3} /></label>
        <label>Type “{expectedConfirmation}”<input value={confirmation} onChange={(event) => setConfirmation(event.target.value)} autoComplete="off" autoCapitalize="characters" autoCorrect="off" spellCheck={false} /></label>
        <label>Confirm administrator password<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
        {error && <div className="message pattern-blocked" role="alert"><Icon name="alert" />{error}</div>}
        <footer className="dialog-actions">
          <MachineNote device={device} keeps="24 hours" blockedReason={blockedReason} />
          <button className="button secondary" type="button" disabled={busy} onClick={onClose}>Cancel</button>
          <button className="button destructive" disabled={busy || Boolean(blockedReason)}>{busy ? 'Creating durable job…' : `Delete ${users.length} user${users.length === 1 ? '' : 's'} safely`}</button>
        </footer>
      </form>
    </Dialog>
  )
}

// Plain words for the reasons ADD itself gives; anything else is what the machine answered.
const notDeletedReasons: Record<string, string> = {
  USER_PRECONDITION_CHANGED: 'This person changed or left the machine after you selected the name. Press Sync from terminal, then check the list.',
  COMMAND_EXPIRED: 'The machine did not confirm it in time. Press Sync from terminal, then check the list.',
  JOB_EXPIRED: 'The machine did not do it within 24 hours.',
  JOB_CANCELED: 'The deletion was stopped before this person was deleted.',
}
const notDeletedReason = (item: UserDeletionJob['items'][number]) =>
  notDeletedReasons[item.error_code || ''] || item.error_message
  || (item.status === 'CANCELED' ? notDeletedReasons.JOB_CANCELED : 'No reason was given.')

export function BulkDeletionProgress({
  job,
  onCancel,
  onDismiss,
}: {
  job: UserDeletionJob
  onCancel: (password: string) => Promise<void>
  onDismiss?: () => void
}) {
  const active = ['QUEUED', 'RUNNING', 'CANCEL_REQUESTED'].includes(job.status)
  const notDeleted = job.items.filter((item) => ['FAILED', 'EXPIRED', 'CANCELED'].includes(item.status))
  const [cancelOpen, setCancelOpen] = useState(false)
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const closeCancel = () => { setCancelOpen(false); setPassword(''); setError('') }
  const openCancelRef = useRef<HTMLButtonElement>(null)
  // “Keep deleting” goes away with the box: the keyboard goes back to the button that opened it.
  const keptDeleting = useRef(false)
  useEffect(() => {
    if (cancelOpen || !keptDeleting.current) return
    keptDeleting.current = false
    openCancelRef.current?.focus({ preventScroll: true })
  }, [cancelOpen])
  const cancelJob = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || !password) return
    setBusy(true)
    setError('')
    try {
      await onCancel(password)
      closeCancel()
    } catch (reason) {
      if (passwordRejected(reason)) setPassword('')
      setError(reason instanceof Error ? reason.message : 'Unable to cancel deletion job.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className={`command-progress bulk-deletion-progress pattern-${statusPattern(job.status)}${!active && onDismiss ? ' can-dismiss' : ''}`} aria-live="polite">
      <span className="command-symbol"><Icon name={job.status === 'SUCCEEDED' ? 'check' : ['PARTIAL', 'FAILED', 'EXPIRED'].includes(job.status) ? 'alert' : 'refresh'} /></span>
      <div>
        <p className="eyebrow">DURABLE BULK USER DELETION</p>
        <h3>{job.status === 'PARTIAL' ? 'Partly done' : humanizeStatus(job.status)}</h3>
        <p>
          {job.counts.succeeded} deleted · {job.counts.pending} waiting ·{' '}
          {job.counts.failed} failed · {job.counts.canceled} cancelled · {job.counts.expired} ran out of time
        </p>
        {!active && job.completed_at && <p>Finished {dateTime(job.completed_at)}</p>}
        {notDeleted.length > 0 && <>
          <p>Not deleted:</p>
          <ul tabIndex={0} aria-label="People who were not deleted">
            {notDeleted.map((item) => <li key={item.user_key}><strong>{item.display_name || 'No name on the terminal'}</strong> (User {item.user_id}): {notDeletedReason(item)}</li>)}
          </ul>
        </>}
      </div>
      {!active && onDismiss && <button className="icon-button" type="button" aria-label="Close this finished deletion" title="Close" onClick={onDismiss}><Icon name="x" /></button>}
      {active && job.status !== 'CANCEL_REQUESTED' && (
        <form className="bulk-cancel" onSubmit={cancelJob}>
          {!cancelOpen ? (
            <button ref={openCancelRef} className="button secondary" type="button" onClick={() => setCancelOpen(true)}>Cancel untouched users</button>
          ) : (
            <>
              <input aria-label="Administrator password to cancel" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder="Administrator password" aria-invalid={Boolean(error)} />
              <button className="button secondary" type="button" disabled={busy} onClick={() => { keptDeleting.current = true; closeCancel() }}>Keep deleting</button>
              <button className="button destructive" disabled={busy || !password}>{busy ? 'Cancelling…' : 'Confirm cancel'}</button>
              {error && <span className="field-error" role="alert">{error}</span>}
            </>
          )}
        </form>
      )}
    </section>
  )
}
