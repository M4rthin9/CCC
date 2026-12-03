import { reservationChanged } from '../services/reservationChanges';
import { PUBLIC_LOOKUP_FIELDS, LOOKUP_CACHE_TTL } from '../constants';
import { sanitizeStr } from '../config';
import { lookupCacheKey } from '../cache/keys';
import { d1CacheGetVersioned, d1CachePutVersioned } from '../cache/d1Cache';
import { getScopeVersion } from '../db/queries/settings';
import {
  getActiveReservations,
  getArchivedReservations,
  getReservationsByPrisonerId,
  getPaymentSubmittedRefs,
  insertReservation,
  countPublicPrisonerBookings,
  getAllRefs,
  hasUnpaidVisOnOtherDate,
  hasUnpaidVisForPrisoners,
  hasReusableVis,
} from '../db/queries/reservations';
import { verifyTurnstileToken } from '../middleware/turnstile';
import { invalidatePrisonerLookupCache } from '../cache/invalidation';
import { logEvent } from '../services/logger';
import {
  validateSaveReservation,
  validateSaveTableReservation,
  generateUniqueRefServer,
  findDuplicateActive,
  autoApproveTableVisitors,
} from '../services/reservationService';
import {
  checkTableCapacity,
  checkTableSeats,
  dayFullMessage,
  getTableBookingConfig,
  holdExpiryFrom,
  tableBookingOpeningError,
} from '../services/tableCapacity';
import { getPublicBookingConfig, publicCapacityForDate, visitsFullMessage } from '../services/publicCapacity';
import { TABLE_AGREEMENT_TEXT, TABLE_AGREEMENT_VERSION, tableAgreementError } from '../services/tableAgreement';
import { bookingWindowError, getBookingWindow, isBookableDate } from '../services/bookingWindow';
import { BOOKING_TYPE_PRISONER, BOOKING_TYPE_TABLE, TABLE_REF_PREFIX } from '../constants';
import { normalizeVisitDateISO } from '../config';
import { applyServerPricing, parseExtraPrisoners } from '../services/pricing';
import { getPrisonerDiscipline } from '../services/disciplineService';
import { prisonerBookingBanError } from '../services/bookingBlacklist';
import { applyReturningVisitorApprovals } from '../services/visitorClearance';
import { notify } from '../services/notifications';
import { Env, Reservation } from '../types';
import {
  usesVisWaitlist,
  VIS_WAITING,
  visQueueApplies,
  visVisitorId,
  visWaitlistEnabled,
} from '../services/visWaitlistPolicy';

export async function handlePing(): Promise<Record<string, unknown>> {
  return { status: 'ok', pong: true, timestamp: new Date().toISOString() };
}

export function handleGetBackendUrl(request: Request): Record<string, unknown> {
  const url = new URL(request.url);
  return { url: url.origin };
}

export function handleResolveUrl(request: Request): Record<string, unknown> {
  const url = new URL(request.url);
  return {
    status: 'ok',
    url: url.origin,
    resolvedUrl: url.origin,
    message: 'resolveUrl endpoint reached successfully',
  };
}

export async function handleTestConnection(env: Env): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = { status: 'ok', message: 'Connected', timestamp: new Date().toISOString() };
  try {
    const info = await env.DB.prepare('SELECT COUNT(*) as c FROM reservations').first<{ c: number }>();
    result.database = 'D1 (SQLite)';
    result.reservationCount = info?.c ?? 0;
  } catch (e) {
    result.databaseError = String(e);
    result.message = 'Connected to worker, but database unavailable';
  }
  return result;
}

export async function handleGetSheetInfo(env: Env): Promise<Record<string, unknown>> {
  try {
    const tables = [
      'reservations',
      'reservations_archive',
      'prisoners',
      'users',
      'roles',
      'event_log',
      'notes',
      'settings',
    ];
    const allTables: Array<{ name: string; rows: number }> = [];
    for (const t of tables) {
      const r = await env.DB.prepare(`SELECT COUNT(*) as c FROM ${t}`).first<{ c: number }>();
      allTables.push({ name: t, rows: r ? Number(r.c) : 0 });
    }
    const sample = await getActiveReservations(env.DB);
    return {
      status: 'ok',
      databaseName: 'ccc-reservations',
      allTables,
      mainSheet: {
        name: 'reservations',
        totalRows: allTables.find((t) => t.name === 'reservations')?.rows ?? 0,
        headers: Object.keys(sample[0] ?? {}),
        sampleRow: sample[0] ?? {},
      },
    };
  } catch (e) {
    return { status: 'error', message: 'Failed to get sheet info: ' + String(e) };
  }
}

export async function handleSaveReservation(
  env: Env,
  body: Record<string, unknown>,
  meta: { ip: string; userAgent: string }
): Promise<Record<string, unknown>> {
  const validation = validateSaveReservation(body);
  if (!validation.ok) return { status: 'error', message: validation.message };

  // Admin open/close switch and closed dates — checked before Turnstile so a
  // refused booking does not burn the visitor's token.
  const bookingWindow = await getBookingWindow(env);
  const windowError = bookingWindowError(bookingWindow, normalizeVisitDateISO(validation.data.visitDateISO));
  if (windowError) return { status: 'error', message: windowError, closed: true };

  // Turnstile gate (public booking path only). Fail closed on bad/missing token.
  const remoteIp = sanitizeStr(body.ip, 64) || meta.ip || undefined;
  if (!(await verifyTurnstileToken(env, body.turnstileToken, remoteIp))) {
    return { status: 'error', message: '⚠️ ไม่ผ่านการตรวจสอบความปลอดภัย (Turnstile) — กรุณาลองใหม่อีกครั้ง' };
  }

  const data = validation.data;
  const submittedAt = new Date();
  const visWaitlist = usesVisWaitlist(env, data.visitDateISO, submittedAt);
  if (
    visWaitlist &&
    (!visVisitorId(data.visitorId) || !isBookableDate(String(data.visitDateISO), bookingWindow, submittedAt))
  ) {
    return { status: 'error', message: '⚠️ กรุณาตรวจสอบข้อมูลผู้จองหลักและเลือกวันที่เปิดรับจอง' };
  }
  const otherDateResult = {
    status: 'error',
    existingUnpaidVis: true,
    message: 'มีรายการ VIS ที่ยังไม่ชำระเงิน กรุณาดำเนินการต่อกับรายการเดิมในหน้าตรวจสอบสถานะ',
  };
  if (visWaitlist && (await hasUnpaidVisOnOtherDate(env.DB, data.visitorId, data.visitDateISO, submittedAt))) {
    return otherDateResult;
  }
  const prisonerUnpaidResult = {
    status: 'error',
    message: 'มีรายการเยี่ยมก่อนหน้าที่ยังไม่ชำระเงิน กรุณารอให้รายการเดิมเสร็จสิ้นก่อนจองวันอื่น',
  };
  if (visWaitlist && (await hasUnpaidVisForPrisoners(env.DB, data, submittedAt))) return prisonerUnpaidResult;
  const reusableResult = {
    status: 'error',
    existingUnpaidVis: true,
    message: 'มีรายการ VIS เดิมที่เลือกวันใหม่ได้ กรุณาดำเนินการต่อในหน้าตรวจสอบสถานะ',
  };
  if (visWaitlist && (await hasReusableVis(env.DB, data))) return reusableResult;

  // Server-authoritative pricing: never trust client-submitted totals/counts.
  const { clientTotal, serverTotal } = applyServerPricing(data);
  if (clientTotal !== undefined && clientTotal !== serverTotal) {
    await logEvent(
      env,
      'public',
      'pricing_override',
      String(data.ref || ''),
      { clientTotal, serverTotal },
      'success',
      meta
    );
  }

  const newPrisonerId = String(data.prisonerId || '').trim();
  const banError = await prisonerBookingBanError(env, newPrisonerId);
  if (banError) return { status: 'error', message: banError, banned: true };

  const discipline = await getPrisonerDiscipline(env, newPrisonerId);
  if (discipline.restricted) {
    return { status: 'error', message: discipline.message };
  }

  const dupRef = await findDuplicateActive(env, newPrisonerId, String(data.visitDateISO || ''), null);
  if (dupRef !== null) {
    return {
      status: 'error',
      message:
        '⚠️ ไม่สามารถจองได้ — มีการจองผู้ต้องขังหมายเลข "' +
        newPrisonerId +
        '" ในวันนี้อยู่แล้ว' +
        (dupRef ? ' (Ref: ' + dupRef + ')' : ''),
    };
  }

  // Hard daily cap on public bookings: every submission for the date consumes a
  // slot unless a booking was cancelled before its Bangkok visit date.
  const perDay = publicCapacityForDate(await getPublicBookingConfig(env), String(data.visitDateISO || ''));
  const used = visWaitlist ? 0 : await countPublicPrisonerBookings(env.DB, String(data.visitDateISO || ''));
  if (!visWaitlist && used >= perDay) {
    return { status: 'error', message: visitsFullMessage(perDay), full: true, used };
  }

  const existingRefs = await getAllRefs(env.DB);
  let ref = String(data.ref || '').trim();
  if (!ref || existingRefs.includes(ref)) {
    ref = generateUniqueRefServer(existingRefs);
  }
  data.ref = ref;

  const reusedParticipants = await applyReturningVisitorApprovals(env.DB, data);
  const now = submittedAt.toISOString();
  const row: Record<string, unknown> = {
    ...data,
    // insertReservation writes '' for any column it is not given, so the D1
    // DEFAULT never applies — state the type explicitly.
    bookingType: BOOKING_TYPE_PRISONER,
    createdAt: now,
    updatedAt: now,
    version: 1,
    createdBy: 'public',
    ...(visWaitlist ? { visQueuedAt: now } : {}),
  };

  if (!(await insertReservation(env.DB, row, { perDay, nowIso: now, visWaitlist }))) {
    if (visWaitlist && (await hasUnpaidVisOnOtherDate(env.DB, data.visitorId, data.visitDateISO, submittedAt))) {
      return otherDateResult;
    }
    if (visWaitlist && (await hasUnpaidVisForPrisoners(env.DB, data, submittedAt))) return prisonerUnpaidResult;
    if (visWaitlist && (await hasReusableVis(env.DB, data))) return reusableResult;
    await logEvent(
      env,
      'public',
      'booking_overbooked',
      ref,
      { visitDateISO: data.visitDateISO, used: perDay },
      'denied',
      meta
    );
    return {
      status: 'error',
      message: visWaitlist ? 'คิวสำหรับวันนี้เต็มแล้ว กรุณาเลือกวันอื่น' : visitsFullMessage(perDay),
      full: true,
      used: perDay,
    };
  }

  await reservationChanged(env);
  await invalidatePrisonerLookupCache(env, newPrisonerId);
  await logEvent(
    env,
    'public',
    'booking_submitted',
    ref,
    {
      visitorName: data.visitorName,
      prisonerName: data.prisonerName,
      visitDate: data.visitDate,
      reusedParticipants,
    },
    'success',
    meta
  );
  await notify(env, {
    ref,
    type: 'booking_submitted',
    prisonerName: data.prisonerName,
    visitDate: data.visitDate,
    total: data.total,
    status: data.status,
  }).catch(() => undefined);
  return { status: 'ok', ref, newStatus: data.status };
}

/**
 * Public no-prisoner "table" booking.
 *
 * Deliberately mirrors handleSaveReservation so the two read side by side, with
 * the prisoner-specific stages removed: there is no prisoner, so the discipline
 * check and the one-booking-per-prisoner-per-day guard have nothing to act on.
 * The flow is therefore book → pay → staff confirm the payment, and the booking
 * is created directly in 'รอชำระเงิน'.
 *
 * In exchange it gains the one rule the visit flow does not have: a hard cap of
 * N tables per visit date, held for a limited time while the visitor pays.
 */
export async function handleSaveTableReservation(
  env: Env,
  body: Record<string, unknown>,
  meta: { ip: string; userAgent: string }
): Promise<Record<string, unknown>> {
  const config = await getTableBookingConfig(env);
  const openingError = tableBookingOpeningError(config);
  if (openingError) return { status: 'error', message: openingError, closed: true, opensAt: config.opensAt };

  const agreementError = tableAgreementError(body);
  if (agreementError) return { status: 'error', message: agreementError, agreementRequired: true };

  // Unlike the legacy visit flow (whose frontend mints its own ref), a table
  // booking lets the server assign it — same '__AUTO__' sentinel handleCreateBooking uses.
  const payload = { ...body };
  if (!String(payload.ref || '').trim()) payload.ref = '__AUTO__';
  const validation = validateSaveTableReservation(payload);
  if (!validation.ok) return { status: 'error', message: validation.message };

  const windowError = bookingWindowError(
    await getBookingWindow(env),
    normalizeVisitDateISO(validation.data.visitDateISO)
  );
  if (windowError) return { status: 'error', message: windowError, closed: true };

  // Turnstile gate (public booking path only). Fail closed on bad/missing token.
  const remoteIp = sanitizeStr(body.ip, 64) || meta.ip || undefined;
  if (!(await verifyTurnstileToken(env, body.turnstileToken, remoteIp))) {
    return { status: 'error', message: '⚠️ ไม่ผ่านการตรวจสอบความปลอดภัย (Turnstile) — กรุณาลองใหม่อีกครั้ง' };
  }

  const data = validation.data;

  const visitDateISO = normalizeVisitDateISO(data.visitDateISO);
  if (!visitDateISO) return { status: 'error', message: 'กรุณาเลือกวันที่เข้าใช้บริการ' };
  data.visitDateISO = visitDateISO;

  // One table seats a fixed number of people, the visitor who books included.
  // Checked before pricing so an oversized party is rejected outright rather
  // than being quoted a total it can never use.
  const seatsError = checkTableSeats(data, config.seatsPerTable);
  if (seatsError) return { status: 'error', message: seatsError, seatsPerTable: config.seatsPerTable };

  // Server-authoritative pricing: same age ladder as a visit booking, minus the
  // prisoner fee — there is no prisoner on this booking.
  const { clientTotal, serverTotal } = applyServerPricing(data, { includePrisonerFee: false });
  if (clientTotal !== undefined && clientTotal !== serverTotal) {
    await logEvent(
      env,
      'public',
      'pricing_override',
      String(data.ref || ''),
      { clientTotal, serverTotal },
      'success',
      meta
    );
  }

  const now = new Date().toISOString();
  const capacity = await checkTableCapacity(env, visitDateISO, config.perDay, now);
  if (!capacity.ok) {
    return { status: 'error', message: dayFullMessage(config.perDay), full: true, used: capacity.used };
  }

  const existingRefs = await getAllRefs(env.DB);
  let ref = String(data.ref || '').trim();
  if (!ref || ref === '__AUTO__' || existingRefs.includes(ref)) {
    ref = generateUniqueRefServer(existingRefs, TABLE_REF_PREFIX);
  }
  data.ref = ref;

  const row: Record<string, unknown> = {
    ...data,
    ...autoApproveTableVisitors(data),
    bookingType: BOOKING_TYPE_TABLE,
    holdExpiresAt: holdExpiryFrom(now, config.holdMinutes),
    createdAt: now,
    updatedAt: now,
    version: 1,
    createdBy: 'public',
    source: 'public-table',
    tableAgreementVersion: TABLE_AGREEMENT_VERSION,
    tableAgreementAcceptedAt: now,
  };

  if (!(await insertReservation(env.DB, row, { perDay: config.perDay, nowIso: now }))) {
    await logEvent(
      env,
      'public',
      'table_booking_overbooked',
      ref,
      { visitDateISO, used: config.perDay },
      'denied',
      meta
    );
    return { status: 'error', message: dayFullMessage(config.perDay), full: true, used: config.perDay };
  }

  await reservationChanged(env);
  await logEvent(
    env,
    'public',
    'table_booking_submitted',
    ref,
    {
      visitorName: data.visitorName,
      visitDate: data.visitDate,
      total: data.total,
      agreement: { version: TABLE_AGREEMENT_VERSION, acceptedAt: now, text: TABLE_AGREEMENT_TEXT },
    },
    'success',
    meta
  );
  // Payment is the immediate next step, so tell the visitor to pay rather than
  // just acknowledging the submission.
  await notify(env, {
    ref,
    type: 'payment_due',
    visitDate: data.visitDate,
    total: data.total,
    status: data.status,
  }).catch(() => undefined);

  return { status: 'ok', ref, holdExpiresAt: row.holdExpiresAt, holdMinutes: config.holdMinutes };
}

function maskRowForPublic(row: Reservation): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  PUBLIC_LOOKUP_FIELDS.forEach((k) => {
    const v = (row as Record<string, unknown>)[k];
    if (v === undefined || v === null || String(v) === '') return;
    if (k === 'extraVisitorNames') {
      out[k] = String(v)
        .split(';;')
        .map((part) => {
          const p = part.split('|');
          return (p[0] || '').trim();
        })
        .filter((n) => n)
        .join(';;');
    } else {
      out[k] = v;
    }
  });
  return out;
}

export async function handleLookupByRef(env: Env, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const ref = sanitizeStr(params.ref, 64);
  const prisonerId = sanitizeStr(params.prisonerId, 64);
  if (!ref && !prisonerId) return { status: 'error', message: 'Missing ref or prisonerId' };

  const waitlist = visWaitlistEnabled(env);
  const cacheKey = lookupCacheKey(env, ref, prisonerId) + (waitlist ? ':vis-waitlist' : '') + ':payment-submitted';
  // Staff writes advance this version even when only the reference lookup is
  // explicitly invalidated. Prisoner and co-prisoner searches must refresh too.
  let version: number;
  try {
    version = await getScopeVersion(env.DB, 'reservations');
  } catch {
    version = -1;
  }
  const { hit } = await d1CacheGetVersioned<Record<string, unknown>[]>(env.DB, cacheKey, version);
  if (Array.isArray(hit)) return { status: 'ok', rows: hit };

  let matches: Reservation[];
  if (ref) {
    const active = await getActiveReservations(env.DB);
    matches = active.filter((r) => String(r.ref).toUpperCase() === ref.toUpperCase());
  } else {
    matches = await getReservationsByPrisonerId(env.DB, prisonerId);
  }

  if (matches.length === 0) {
    const archived = await getArchivedReservations(env.DB);
    if (ref) matches = archived.filter((r) => String(r.ref).toUpperCase() === ref.toUpperCase());
    else
      matches = archived.filter(
        (r) =>
          String(r.prisonerId).trim() === prisonerId ||
          parseExtraPrisoners(r.extraPrisoners).some((p) => p.id === prisonerId)
      );
  }

  const masked = matches.map(maskRowForPublic);
  const submittedRefs = await getPaymentSubmittedRefs(
    env.DB,
    matches.filter((row) => row.status === 'รอชำระเงิน').map((row) => row.ref)
  );
  matches.forEach((row, i) => {
    if (submittedRefs.has(row.ref)) masked[i]!.paymentSubmitted = true;
  });
  if (waitlist && matches.some((row) => row.bookingType !== BOOKING_TYPE_TABLE)) {
    const queue = await env.DB.prepare(
      `SELECT ref, visQueuedAt, holdExpiresAt, visSlipSubmittedAt
      FROM reservations WHERE ref IN (SELECT value FROM json_each(?))`
    )
      .bind(JSON.stringify(matches.map((r) => r.ref)))
      .all<{ ref: string; visQueuedAt: string; holdExpiresAt: string; visSlipSubmittedAt: string }>();
    const states = new Map((queue.results || []).map((row) => [row.ref, row]));
    matches.forEach((row, i) => {
      const state = states.get(row.ref);
      const out = masked[i];
      if (!state || !out || !visQueueApplies(env, row, state.visQueuedAt)) return;
      out.visManaged = true;
      out.visDeadline = state.holdExpiresAt;
      out.visPendingVerification = Boolean(state.visSlipSubmittedAt) && row.status === 'รอชำระเงิน';
      if (row.status === 'รอชำระเงิน' && !state.holdExpiresAt) out.status = VIS_WAITING;
    });
  }
  await d1CachePutVersioned(env.DB, cacheKey, version, masked, LOOKUP_CACHE_TTL);
  return { status: 'ok', rows: masked };
}
