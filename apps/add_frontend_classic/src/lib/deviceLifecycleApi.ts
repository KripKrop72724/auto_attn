import { api, ApiError } from '../api'
import type {
  Device, RedundancyAction, RemovalPreview, RemovalWarning, RemoveDeviceResult, RemovedDevice,
} from '../types'

// Every call for removing, restoring and pairing devices lives here, so the
// paths and field names can be adjusted in one place.

const devicePath = (connectorId: string) => `/api/v1/devices/${encodeURIComponent(connectorId)}`

export const fetchRemovalPreview = (connectorId: string, signal?: AbortSignal) =>
  api<RemovalPreview>(`${devicePath(connectorId)}/removal-preview`, { signal })

export const removeDevice = (connectorId: string, body: { typed_confirmation: string; reason: string; idempotency_key: string }) =>
  api<RemoveDeviceResult>(`${devicePath(connectorId)}/remove`, { method: 'POST', body: JSON.stringify(body) })

export const restoreDevice = (connectorId: string, body: { reason: string; idempotency_key: string }) =>
  api<{ device?: Device | null; duplicate_serial_quarantine?: boolean } | undefined>(`${devicePath(connectorId)}/restore`, { method: 'POST', body: JSON.stringify(body) })

export const listRemovedDevices = async (signal?: AbortSignal) => {
  const response = await api<{ rows?: RemovedDevice[] } | RemovedDevice[]>('/api/v1/removed-devices', { signal })
  return Array.isArray(response) ? response : response?.rows || []
}

export const changeRedundancy = (
  connectorId: string,
  body: { action: RedundancyAction; primary_connector_id?: string; idempotency_key: string },
) => api<Device | { device?: Device | null } | undefined>(`${devicePath(connectorId)}/redundancy`, { method: 'POST', body: JSON.stringify(body) })

/** Some endpoints answer with the device, some wrap it; read either safely. */
export function deviceFromResponse(value: unknown): Device | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Partial<Device> & { device?: unknown }
  if (typeof row.connector_id === 'string') return row as Device
  const nested = row.device as Partial<Device> | null | undefined
  return nested && typeof nested.connector_id === 'string' ? nested as Device : null
}

export const warningText = (warning: RemovalWarning) =>
  typeof warning === 'string' ? warning : warning?.message || ''

// Plain words for the server's refusal codes.
const lifecycleRefusals: Record<string, string> = {
  CONFIRMATION_MISMATCH: 'The name you typed does not match the device name. Type it exactly as shown.',
  ALREADY_REMOVED: 'This device was already removed from ADD.',
  DEVICE_BUSY: 'ADD is busy with this device right now. Try again in a few seconds.',
  REASON_REQUIRED: 'Say why, in at least 5 characters.',
  NOT_REMOVED: 'This device is not removed, so there is nothing to restore.',
  MAC_REUSED: 'This board has already been set up again as a new device, so it cannot be restored now.',
  SELF_LINK: 'A device cannot be its own backup.',
  BACKUP_CHAIN: 'That device is itself a backup. Pick the main device instead.',
  NOT_IN_SERVICE: 'That device is not in service (removed from ADD or not set up), so it cannot do this.',
  IS_SPARE: 'Spare devices cannot be paired. Return the device to the active fleet first.',
  FAMILY_MISMATCH: 'Both boards must read the same kind of terminal. Backups work only with ZKT terminals.',
  UNLINK_FIRST: 'This device is paired with another board, so this cannot be done. If the board is broken or taken away, use Controls › Remove from ADD. To separate the two boards, open the backup and press Unlink there.',
  BACKUP_READ_ONLY: 'This is a backup device, so it only sends attendance. Use the main device for user changes, temporary admin and restarts.',
  IDEMPOTENCY_KEY_REUSED: 'This request was already used for a different action. Try again.',
}

// The server ends some sentences with its code in brackets; people do not need it.
const withoutCode = (message: string) => message.replace(/\.? \([A-Z]+(?:_[A-Z0-9]+)+\)\.?$/, '.')
// Only for these codes the server's sentence says something ours cannot know (which other device).
const serverAddsFact = new Set(['MAC_REUSED', 'UNLINK_FIRST'])

export interface LifecycleFailure {
  code: string | null
  summary: string
  details: string[]
}

export function explainLifecycleError(error: unknown, fallback: string): LifecycleFailure {
  if (!(error instanceof ApiError)) {
    return { code: null, summary: error instanceof Error && error.message ? error.message : fallback, details: [] }
  }
  // FastAPI may send the code as the whole detail string.
  const code = error.code || (/^[A-Z][A-Z0-9_]{2,}$/.test(error.message) ? error.message : null)
  const known = code ? lifecycleRefusals[code] : undefined
  const details = known && code && serverAddsFact.has(code) && error.message && error.message !== known && error.message !== code ? [withoutCode(error.message)] : []
  if (error.status === 404 && !known) return { code, summary: 'This device is no longer in ADD.', details: [] }
  return { code, summary: known || (code === error.message ? fallback : withoutCode(error.message)) || fallback, details }
}

/** A refusal message for any action that may hit the pairing rules. */
export const lifecycleErrorText = (error: unknown, fallback: string) => explainLifecycleError(error, fallback).summary
