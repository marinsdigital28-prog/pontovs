'use client';

import { isPartialRequest, requestCreditMinutes } from '@/lib/request-credit';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { isScheduledDay, parseWorkDays } from '@/lib/timesheet-schedule';
import { resolveDaySchedule } from '@/lib/day-schedule';
import { getOperationalAbono, operationalJustifiedMinutes, shouldHidePunchesForDay, shouldSuppressAbono } from '@/lib/operational-abonos';
import { filterPunchesOutsideCertificates } from '@/lib/certificate-conflicts';
import { certificateMinutesForDay as libCertificateMinutesForDay, dayMinuteOf } from '@/lib/certificate-calculation';
import { brazilDateKey } from '@/lib/brazil-time';
import { dayLabel, isFlexibleEmployee, monthSwapMarks, type SwapMark } from '@/lib/day-swap';
import './folha-ponto.css';
import './folha-preclose.css';

type Employee = {
  id: string; name: string; employeeNumber: string | null; cpf?: string | null; jobTitle?: string | null;
  workDays?: string | null; scheduleStart?: string | null; scheduleEnd?: string | null; scheduleByDay?: string | null;
  profileJson?: string | null; profile?: unknown;
};
type RecordItem = {
  id: string; type: string; timestamp: string; status: string; origin: string;
  user: { id: string; name: string; employeeNumber: string | null; cpf?: string | null; jobTitle: string | null };
};
type DayRow = {
  date: string; weekday: string; punches: RecordItem[]; worked: number | null; creditedWorked: number | null; expected: number | null;
  justified: number | null; missing: number | null; surplus: number | null; balance: number | null;
  absent: boolean; late: boolean; certificate: boolean; incomplete: boolean; schedule: string;
  eventLabel: string; eventTime: string;
  scheduled?: boolean; extraDay?: boolean;
  /** Troca de dia (jornada flexível): só rótulo; horas não mudam. */
  swap?: SwapMark;
};
type CertificateItem = {
  userId: string; type?: string; startDate: string; endDate: string;
  startTime?: string | null; endTime?: string | null; hoursPerDayMinutes?: number | null; status: string; origin?: string | null;
};
type ApprovedRequest = {
  employeeId: string; type: 'AUSENCIA' | 'TROCA_DIA'; status: string; startDate: string; endDate: string; reason: string;
  classification?: string | null; details?: string | null; returnExpected?: boolean | null;
};

const typeLabels: Record<string, string> = { ENTRADA: 'E', INTERVALO: 'I', RETORNO: 'R', SAIDA: 'S' };
const weekdayNames = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
const weekdayCodes: Record<number, string> = { 0: 'DOM', 1: 'SEG', 2: 'TER', 3: 'QUA', 4: 'QUI', 5: 'SEX', 6: 'SÁB' };
const allEmployeesValue = '__ALL__';
const certificateTypeLabels: Record<string, string> = {
  DIA_INTEGRAL: 'Atestado',
  DIA_EXTRA: 'Dia extra',
  PERIODO_DIAS: 'Atestado',
  HORAS: 'Atestado',
  PERIODO_HORAS: 'Atestado',
  CONSULTA_MEDICA: 'Consulta médica',
  PERICIA_JUDICIAL: 'Perícia judicial',
  DECLARACAO_COMPARECIMENTO: 'Declaração de comparecimento',
  SAIDA_MEDICA: 'Saída médica',
  TRABALHO_EXTERNO: 'Trabalho externo',
  TRABALHO_EXTERNO_HORAS: 'Trabalho externo',
  OUTRO: 'Atestado — outro',
};

function currentMonth() {
  return brazilDateKey(new Date()).slice(0, 7);
}
function monthBounds(month: string) {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(y, m, 0).getDate();
  return {
    from: `${month}-01`,
    to: `${month}-${String(last).padStart(2, '0')}`,
    lastDay: last,
    label: new Date(y, m - 1, 1).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric', timeZone: 'America/Sao_Paulo' }),
  };
}
function formatTime(value: string) {
  return new Date(value).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
}
function monthLabel(month: string) {
  const [year, value] = month.split('-').map(Number);
  return new Date(year, value - 1, 1).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
}
function minutesFromClock(value: string | null | undefined) {
  if (!value) return null;
  const match = value.match(/^(\d{1,2}):(\d{2})/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}
function formatMinutes(value: number | null) {
  if (value === null) return '—';
  const sign = value < 0 ? '-' : '';
  const absolute = Math.abs(Math.round(value));
  return `${sign}${String(Math.floor(absolute / 60)).padStart(2, '0')}:${String(absolute % 60).padStart(2, '0')}`;
}
function dayKey(value: string) { return brazilDateKey(new Date(value)); }
function minutesBetween(start: string, end: string) {
  return Math.max(0, Math.round((new Date(end).getTime() - new Date(start).getTime()) / 60000));
}
function calculateWorked(punches: RecordItem[]) {
  const ordered = [...punches].sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
  let total = 0;
  const pairs: Array<[string, string]> = [];
  const entry = ordered.find((punch) => punch.type === 'ENTRADA');
  const interval = ordered.find((punch) => punch.type === 'INTERVALO' && entry && new Date(punch.timestamp) > new Date(entry.timestamp));
  const retorno = ordered.find((punch) => punch.type === 'RETORNO' && interval && new Date(punch.timestamp) > new Date(interval.timestamp));
  const saida = ordered.find((punch) => punch.type === 'SAIDA' && retorno && new Date(punch.timestamp) > new Date(retorno.timestamp));
  if (entry && interval) pairs.push([entry.timestamp, interval.timestamp]);
  if (retorno && saida) pairs.push([retorno.timestamp, saida.timestamp]);
  if (!pairs.length && ordered.length >= 2) pairs.push([ordered[0].timestamp, ordered[ordered.length - 1].timestamp]);
  for (const [start, end] of pairs) total += minutesBetween(start, end);
  return ordered.length ? total : null;
}
function workedSpans(punches: RecordItem[], date: string): Array<[number, number]> {
  const ordered = [...punches].sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
  const entry = ordered.find((punch) => punch.type === 'ENTRADA');
  const interval = ordered.find((punch) => punch.type === 'INTERVALO' && entry && new Date(punch.timestamp) > new Date(entry.timestamp));
  const retorno = ordered.find((punch) => punch.type === 'RETORNO' && interval && new Date(punch.timestamp) > new Date(interval.timestamp));
  const saida = ordered.find((punch) => punch.type === 'SAIDA' && retorno && new Date(punch.timestamp) > new Date(retorno.timestamp));
  const pairs: Array<[string, string]> = [];
  if (entry && interval) pairs.push([entry.timestamp, interval.timestamp]);
  if (retorno && saida) pairs.push([retorno.timestamp, saida.timestamp]);
  if (!pairs.length && ordered.length >= 2) pairs.push([ordered[0].timestamp, ordered[ordered.length - 1].timestamp]);
  return pairs.map(([a, b]) => [dayMinuteOf(a, date), dayMinuteOf(b, date)]);
}
function certificateMinutesForDay(item: CertificateItem, date: string, scheduleStart: number, scheduleEnd: number, fullDay: boolean, expected: number | null, worked: Array<[number, number]> = []) {
  if (!['APROVADO', 'ATIVO'].includes(item.status) || item.startDate.slice(0, 10) > date || item.endDate.slice(0, 10) < date || expected === null) return 0;
  if (!item.startTime || !item.endTime) return expected;
  // Atestado parcial: só os minutos sem batida (mesma regra do PDF, lib/certificate-calculation).
  if (worked.length) return libCertificateMinutesForDay({ type: item.type, coverageType: 'HOURS', startDate: date, endDate: date, eventDate: date, startTime: item.startTime.slice(0, 5), endTime: item.endTime.slice(0, 5), status: item.status }, date, scheduleStart, scheduleEnd, fullDay, expected, worked);
  const [startHour, startMinute] = item.startTime.split(':').map(Number);
  const [endHour, endMinute] = item.endTime.split(':').map(Number);
  const start = Math.max(scheduleStart, startHour * 60 + startMinute);
  const end = Math.min(scheduleEnd, endHour * 60 + endMinute);
  if (end <= start) return 0;
  let minutes = end - start;
  if (fullDay) minutes -= Math.max(0, Math.min(end, 13 * 60) - Math.max(start, 12 * 60));
  return Math.min(expected, Math.max(0, minutes));
}

function buildDayRows(employee: Employee, records: RecordItem[], month: string, certificates: CertificateItem[], requests: ApprovedRequest[]): DayRow[] {
  const rows = buildDayRowsBase(employee, records, month, certificates, requests);
  // Jornada flexível: troca de dia na semana (seg–dom), inclusive "Dia extra" lançado pelo gestor.
  // O previsto do dia trocado vai para o dia em que veio (faltado: previsto 0, sem saldo negativo). Saldo do mês igual.
  const today = brazilDateKey(new Date());
  const marks: Map<string, SwapMark> = isFlexibleEmployee(employee)
    ? monthSwapMarks(rows.filter((r) => r.date <= today).map((r) => ({
      date: r.date, scheduled: Boolean(r.scheduled), worked: r.punches.length > 0, covered: r.certificate,
    })), today)
    : new Map();
  // Troca de dia lançada pelo gestor (pedido TROCA_DIA aprovado e lançado): mesma regra do PDF (lib/timesheet-rows).
  for (const q of requests) {
    if (q.employeeId !== employee.id || q.type !== 'TROCA_DIA' || q.status !== 'APROVADO' || !(q as any).launchedAt) continue;
    const missed = rows.find((r) => r.date === q.startDate.slice(0, 10)); const extra = rows.find((r) => r.date === q.endDate.slice(0, 10));
    if (!missed || !extra || missed === extra || missed.date >= today || extra.date >= today || marks.has(missed.date) || marks.has(extra.date)) continue;
    if (!missed.scheduled || !missed.absent || extra.scheduled || !extra.punches.length) continue;
    marks.set(extra.date, { role: 'EXTRA', other: missed.date, text: `veio no lugar de ${dayLabel(missed.date)}` });
    marks.set(missed.date, { role: 'MISSED', other: extra.date, text: `trocado por ${dayLabel(extra.date)}` });
  }
  if (!marks.size) return rows;
  const out = rows.map((r) => { const m = marks.get(r.date); return m ? { ...r, swap: m, absent: false } : r; });
  for (const r of out) {
    if (r.swap?.role !== 'EXTRA') continue;
    const mr = out.find((x) => x.date === r.swap!.other);
    if (!mr || mr.expected === null) continue;
    const exp = (r.expected ?? 0) + mr.expected;
    const done = r.creditedWorked ?? 0;
    Object.assign(r, { expected: exp, creditedWorked: done, missing: Math.max(0, exp - done), surplus: Math.max(0, done - exp), balance: done - exp });
    const mDone = mr.creditedWorked ?? 0;
    Object.assign(mr, { expected: 0, missing: 0, surplus: mDone, balance: mDone });
  }
  return out;
}
function buildDayRowsBase(employee: Employee, records: RecordItem[], month: string, certificates: CertificateItem[], requests: ApprovedRequest[]): DayRow[] {
  const [year, monthNumber] = month.split('-').map(Number);
  const lastDay = new Date(year, monthNumber, 0).getDate();
  const hasSchedule = Boolean(employee.scheduleStart && employee.scheduleEnd);
  const workDays = employee.workDays ? parseWorkDays(employee.workDays) : new Set(['SEG', 'TER', 'QUA', 'QUI', 'SEX']);
  const scheduleStart = minutesFromClock(employee.scheduleStart);
  const scheduleEnd = minutesFromClock(employee.scheduleEnd);
  const scheduleSpan = hasSchedule && scheduleStart !== null && scheduleEnd !== null ? Math.max(0, scheduleEnd - scheduleStart) : null;
  const lunchMinutes = scheduleSpan !== null && scheduleSpan > 6 * 60 ? 60 : 0;
  const expectedMinutes = scheduleSpan === null ? null : Math.max(0, scheduleSpan - lunchMinutes);
  return Array.from({ length: lastDay }, (_, index) => {
    const date = `${month}-${String(index + 1).padStart(2, '0')}`;
    const suppressAbono = shouldSuppressAbono(employee.employeeNumber, date);
    const hidePunches = shouldHidePunchesForDay(employee.employeeNumber, date);
    const rawDayPunches = hidePunches ? [] : records.filter((record) => record.user.id === employee.id && dayKey(record.timestamp) === date);
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    const daySchedule = resolveDaySchedule(employee.scheduleByDay, employee.workDays, employee.scheduleStart, employee.scheduleEnd, weekday, employee.employeeNumber);
    const scheduled = Boolean(daySchedule) && isScheduledDay(workDays, weekdayCodes[weekday]);
    // Atestado de dia inteiro em dia fora da escala não abona nada: não esconde as batidas (mesma regra do PDF).
    const dayCertificates = suppressAbono
      ? []
      : certificates
          .filter((item) => item.userId === employee.id && (scheduled || Boolean(item.startTime && item.endTime)))
      .map((item) => ({
        userId: item.userId, type: item.type, startDate: item.startDate, endDate: item.endDate,
        startTime: item.startTime, endTime: item.endTime, status: item.status, origin: item.origin ?? null,
      }));
    const allowedIds = new Set(
      filterPunchesOutsideCertificates(
        rawDayPunches.map((p) => ({ id: p.id, userId: employee.id, timestamp: new Date(p.timestamp) })),
        dayCertificates,
        employee.id,
      ).map((p) => p.id),
    );
    const dayPunches = rawDayPunches.filter((p) => allowedIds.has(p.id));
    const extraDay = !scheduled && !suppressAbono && certificates.some((item) => item.userId === employee.id && item.type === 'DIA_EXTRA' && ['APROVADO', 'ATIVO'].includes(item.status) && item.startDate.slice(0, 10) <= date && item.endDate.slice(0, 10) >= date);
    // Duplicada desconsiderada (leitura do sistema): aparece riscada, fora do cálculo.
    const worked = calculateWorked(dayPunches.filter((p) => p.type !== 'DESCONSIDERADA'));
    const firstPunch = dayPunches[0];
    const firstPunchMinutes = firstPunch ? minutesFromClock(formatTime(firstPunch.timestamp)) : null;
    const late = Boolean(scheduled && firstPunchMinutes !== null && scheduleStart !== null && firstPunchMinutes > scheduleStart + 15);
    const dayStart = daySchedule ? minutesFromClock(daySchedule.start) : scheduleStart;
    const dayEnd = daySchedule ? minutesFromClock(daySchedule.end) : scheduleEnd;
    const span = dayStart !== null && dayEnd !== null ? Math.max(0, dayEnd - dayStart) : null;
    const lunch = span !== null && span > 6 * 60 ? 60 : 0;
    const expected = scheduled && span !== null ? Math.max(0, span - lunch) : scheduled ? expectedMinutes : extraDay ? 0 : null;
    const configuredWorkday = scheduled && expected !== null;
    const certificate = suppressAbono
      ? undefined
      // Só atestado ativo (cancelado não abona nem tapa o ativo do mesmo dia) — mesma regra do PDF.
      : certificates.find((item) => item.userId === employee.id && item.type !== 'DIA_EXTRA' && ['APROVADO', 'ATIVO'].includes(item.status) && item.startDate.slice(0, 10) <= date && item.endDate.slice(0, 10) >= date);
    const quickCert = certificate?.origin === 'TELA_RAPIDA' || certificate?.origin === 'EVENTO_EXTERNO';
    const certHasTimes = Boolean(quickCert && certificate && ['APROVADO', 'ATIVO'].includes(certificate.status) && certificate.startTime && certificate.endTime);
    const approvedRequest = requests.find((item) => item.employeeId === employee.id && item.status === 'APROVADO' && Boolean((item as any).launchedAt) && ((item.type === 'AUSENCIA' && !certHasTimes && item.startDate.slice(0, 10) <= date && item.endDate.slice(0, 10) >= date) || (item.type === 'TROCA_DIA' && (item.startDate.slice(0, 10) === date || item.endDate.slice(0, 10) === date))));
    const certRaw = !suppressAbono && certificate && dayStart !== null && dayEnd !== null ? certificateMinutesForDay(certificate, date, dayStart, dayEnd, daySchedule?.mode === 'FULL', expected, quickCert ? workedSpans(dayPunches.filter((p) => p.type !== 'DESCONSIDERADA'), date) : []) : 0;
    // Evento externo do gestor: abona só o que falta para o previsto (mesma regra do PDF).
    const justifiedByCertificate = certificate?.origin === 'EVENTO_EXTERNO' && expected !== null ? Math.min(certRaw, Math.max(0, expected - Math.max(0, worked ?? 0))) : certRaw;
    const justifiedByRequest = suppressAbono ? 0 : (approvedRequest ? requestCreditMinutes(approvedRequest, expected, worked, dayStart, dayEnd) : 0);
    const opsAbono = getOperationalAbono(employee.employeeNumber, date);
    const justifiedByOps = opsAbono && scheduled ? operationalJustifiedMinutes(opsAbono, daySchedule?.start || employee.scheduleStart, daySchedule?.end || employee.scheduleEnd, expected) : 0;
    const justifiedRaw = Math.max(justifiedByCertificate, justifiedByRequest, justifiedByOps);
    /* FORCE_SUPPRESS_ZERO */
    const justified = suppressAbono ? 0 : justifiedRaw;
    const considered = worked === null ? (justified > 0 ? justified : null) : worked + justified;
    const missing = expected === null || considered === null ? null : Math.max(0, expected - considered);
    const surplus = expected === null || considered === null ? null : Math.max(0, considered - expected);
    const balance = considered === null || expected === null ? null : considered - expected;
    const schedule = extraDay ? 'Dia extra · hora extra (fora da escala)' : !scheduled ? 'Folga' : daySchedule ? `${daySchedule.start}–${daySchedule.end}${daySchedule.mode === 'FULL' ? ' · almoço 1h' : ' · meio exp.'}` : 'Sem horário';
    const covered = justified > 0 || Boolean(approvedRequest?.type === 'AUSENCIA');
    const scheduleLabel = approvedRequest?.type === 'TROCA_DIA'
      ? `${schedule} · troca`
      : certificate?.status === 'PENDENTE'
        ? `${schedule} · atestado pend.`
        : opsAbono
          ? `${schedule} · ${opsAbono.reason}`
          : schedule;
    const types = new Set(dayPunches.map((p) => p.type));
    const incomplete = Boolean(
      configuredWorkday
      && !covered
      && dayPunches.length > 0
      && (!types.has('ENTRADA') || !types.has('SAIDA')),
    );
    let registeredEventLabel = "";
    let registeredEventTime = "";
    if (certificate && ["APROVADO", "ATIVO"].includes(certificate.status) && justifiedByCertificate > 0) {
      registeredEventLabel = certificate.origin === "EVENTO_EXTERNO" ? "Evento externo" : (certificateTypeLabels[certificate.type || ""] || "Atestado");
      if (certificate.startTime && certificate.endTime) {
        registeredEventTime = `${certificate.startTime.slice(0, 5)}–${certificate.endTime.slice(0, 5)}`;
      } else if (certificate.hoursPerDayMinutes != null) {
        const minutes = certificate.hoursPerDayMinutes;
        registeredEventTime = `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}`;
      } else {
        registeredEventTime = "Dia integral";
      }
    } else if (approvedRequest?.type === "AUSENCIA" && justifiedByRequest > 0) {
      registeredEventLabel = approvedRequest.reason || "Ausência aprovada";
      registeredEventTime = isPartialRequest(approvedRequest) ? "Parcial" : "Dia integral";
    } else if (opsAbono && justifiedByOps > 0) {
      registeredEventLabel = opsAbono.reason;
      const eventEnd = (daySchedule?.end || employee.scheduleEnd || "").slice(0, 5);
      registeredEventTime = opsAbono.kind === "FROM_TIME" && opsAbono.fromTime && eventEnd
        ? `${opsAbono.fromTime.slice(0, 5)}–${eventEnd}`
        : "Dia integral";
    }
    return {
      date, weekday: weekdayNames[weekday], punches: dayPunches, worked, creditedWorked: considered, expected, justified, missing, surplus, balance,
      absent: configuredWorkday && !dayPunches.length && !covered, late: configuredWorkday && late && !covered,
      certificate: covered, incomplete, schedule: scheduleLabel,
      eventLabel: registeredEventLabel, eventTime: registeredEventTime,
      scheduled, extraDay,
    };
  });
}

export default function FolhaPontoPanel({ employees }: { employees: Employee[] }) {
  const [month, setMonth] = useState(currentMonth());
  const [employeeId, setEmployeeId] = useState(allEmployeesValue);
  const [printOnlyId, setPrintOnlyId] = useState<string | null>(null);
  const [records, setRecords] = useState<RecordItem[]>([]);
  const [certificates, setCertificates] = useState<CertificateItem[]>([]);
  const [requests, setRequests] = useState<ApprovedRequest[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [signatureData, setSignatureData] = useState<string | null>(null);
  const [signing, setSigning] = useState(false);
  const [batchProgress, setBatchProgress] = useState('');
  const [ocorrencias, setOcorrencias] = useState<Array<{ userId: string; date: string; status: string }>>([]);
  useEffect(() => {
    let alive = true;
    fetch(`/api/admin/ocorrencias?month=${month}`, { cache: 'no-store' }).then((r) => r.ok ? r.json() : { items: [] }).then((d) => { if (alive) setOcorrencias(Array.isArray(d.items) ? d.items : []); }).catch(() => undefined);
    return () => { alive = false; };
  }, [month]);

  const load = useCallback(async () => {
    const bounds = monthBounds(month);
    setLoading(true);
    setError('');
    try {
      const [punchRes, certRes, reqRes, sigRes] = await Promise.all([
        fetch(`/api/admin/punches?from=${bounds.from}&to=${bounds.to}&status=VALID`, { cache: 'no-store' }),
        fetch('/api/admin/certificates', { cache: 'no-store' }),
        fetch('/api/admin/requests', { cache: 'no-store' }),
        fetch('/api/admin/signature', { cache: 'no-store' }),
      ]);
      const punchData = await punchRes.json().catch(() => ({}));
      const certificateData = await certRes.json().catch(() => ({}));
      const requestData = await reqRes.json().catch(() => ({}));
      const sigData = await sigRes.json().catch(() => ({}));
      if (!punchRes.ok) setError(punchData.error || 'Não foi possível carregar marcações.');
      else {
        const list = Array.isArray(punchData.records) ? punchData.records : [];
        setRecords(list.filter((r: RecordItem) => {
          const key = dayKey(r.timestamp);
          return key >= bounds.from && key <= bounds.to;
        }));
      }
      setCertificates(Array.isArray(certificateData.certificates) ? certificateData.certificates : []);
      setRequests((Array.isArray(requestData.requests) ? requestData.requests : []).map((r) => ({
        ...r,
        employeeId: r.employeeId || r.employee?.id || '',
        startDate: typeof r.startDate === 'string' ? r.startDate : String(r.startDate || '').slice(0, 10),
        endDate: typeof r.endDate === 'string' ? r.endDate : String(r.endDate || '').slice(0, 10),
      })).filter((r) => r.employeeId));
      if (sigRes.ok && sigData.signatureData) setSignatureData(sigData.signatureData);
    } catch {
      setError('Falha ao carregar a folha.');
    }
    setLoading(false);
  }, [month]);

  useEffect(() => { void load(); }, [load]);
  // folha-live-poll: atualiza sozinho quando batidas entram
  useEffect(() => {
    const id = window.setInterval(() => { void load(); }, 25000);
    return () => window.clearInterval(id);
  }, [load]);

  const visibleEmployees = useMemo(() => {
    if (!employeeId || employeeId === allEmployeesValue) return employees;
    return employees.filter((e) => e.id === employeeId);
  }, [employees, employeeId]);

  const dayRowsByEmployee = useMemo(
    () => new Map(visibleEmployees.map((employee) => [employee.id, buildDayRows(employee, records, month, certificates, requests)])),
    [month, records, certificates, requests, visibleEmployees],
  );

  const preCloseAudit = useMemo(() => {
    const bounds = monthBounds(month);
    const noSchedule: string[] = [];
    const faltas: Array<{ name: string; days: string[] }> = [];
    const incompletos: Array<{ name: string; days: string[] }> = [];
    let totalFaltas = 0;
    let totalIncompletos = 0;
    let totalAtrasos = 0;
    for (const emp of visibleEmployees) {
      if (!emp.scheduleStart || !emp.scheduleEnd) noSchedule.push((emp.employeeNumber || '—') + ' · ' + emp.name);
      const rows = dayRowsByEmployee.get(emp.id) || [];
      const fDays = rows.filter((r) => r.absent).map((r) => r.date.slice(8));
      const iDays = rows.filter((r) => r.incomplete).map((r) => r.date.slice(8));
      totalFaltas += fDays.length;
      totalIncompletos += iDays.length;
      totalAtrasos += rows.filter((r) => r.late).length;
      if (fDays.length) faltas.push({ name: emp.name, days: fDays });
      if (iDays.length) incompletos.push({ name: emp.name, days: iDays });
    }
    const pendingRequests = requests.filter((r) => {
      if (r.status !== 'PENDENTE') return false;
      const start = String(r.startDate).slice(0, 10);
      const end = String(r.endDate).slice(0, 10);
      return start <= bounds.to && end >= bounds.from;
    });
    const pendingCerts = certificates.filter((c) => {
      if (c.status !== 'PENDENTE') return false;
      const start = String(c.startDate).slice(0, 10);
      const end = String(c.endDate).slice(0, 10);
      return start <= bounds.to && end >= bounds.from;
    });
    const blockers = noSchedule.length + pendingRequests.length + pendingCerts.length + totalIncompletos;
    return { noSchedule, faltas, incompletos, totalFaltas, totalIncompletos, totalAtrasos, pendingRequests, pendingCerts, blockers, ready: blockers === 0 };
  }, [visibleEmployees, dayRowsByEmployee, requests, certificates, month]);

  async function downloadPdfBlob(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function signPdf(emp: Employee) {
    setSigning(true);
    setBatchProgress('');
    setError('');
    try {
      const response = await fetch('/api/admin/timesheet-pdf', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ employeeId: emp.id, month }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        setError(data.error || 'Não foi possível gerar o PDF.');
        setSigning(false);
        return;
      }
      const blob = await response.blob();
      await downloadPdfBlob(blob, `folha-${emp.employeeNumber || emp.id}-${month}.pdf`);
    } catch {
      setError('Falha ao assinar a folha.');
    }
    setSigning(false);
  }

  async function signAllPdfs() {
    if (preCloseAudit.blockers > 0) {
      const ok = window.confirm('Pré-fechamento: ainda há ' + preCloseAudit.blockers + ' pendência(s) (escala, incompletos, solicitações ou atestados).\n\nGerar PDF de todos mesmo assim?');
      if (!ok) return;
    }
    return signAllPdfsInner();
  }
  async function signAllPdfsInner() {
    setSigning(true);
    setError('');
    setBatchProgress(`Gerando PDF de ${employees.length} colaboradores...`);
    try {
      const response = await fetch('/api/admin/timesheet-pdf', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ all: true, month }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        setError(data.error || 'Não foi possível gerar o PDF em lote.');
        setSigning(false);
        setBatchProgress('');
        return;
      }
      const blob = await response.blob();
      await downloadPdfBlob(blob, `folhas-todos-${month}-assinadas.pdf`);
      setBatchProgress(`Pronto: ${employees.length} folhas em 1 PDF.`);
    } catch {
      setError('Falha ao gerar PDF de todos.');
      setBatchProgress('');
    }
    setSigning(false);
  }

  /** Imprime só a folha deste colaborador (as demais ficam ocultas durante a impressão). */
  function printOnly(id: string) {
    setPrintOnlyId(id);
    const clear = () => { setPrintOnlyId(null); window.removeEventListener('afterprint', clear); };
    window.addEventListener('afterprint', clear);
    setTimeout(() => window.print(), 50);
  }

  function handlePrintAll() {
    setPrintOnlyId(null);
    setEmployeeId(allEmployeesValue);
    setTimeout(() => window.print(), 300);
  }

  const bounds = monthBounds(month);

  return (
    <section className="card timesheet-panel folha-ponto-root">
      <div className="section-heading">
        <div>
          <span className="eyebrow">CONFERÊNCIA MENSAL</span>
          <h2>Folha de ponto</h2>
          <p className="small-muted">A4 horizontal · 1 página por colaborador · padrão Espaço Progredir</p>
        </div>
        <div className="row-actions folha-print-actions">
          <input className="input folha-month-input" type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
          <select className="input folha-employee-select" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
            <option value={allEmployeesValue}>Todos os colaboradores</option>
            {employees.map((e) => (
              <option key={e.id} value={e.id}>{e.employeeNumber || '—'} · {e.name}</option>
            ))}
          </select>
          <button className="ghost-btn" type="button" onClick={() => void load()} disabled={loading}>
            {loading ? 'Carregando...' : 'Atualizar'}
          </button>
          <button className="primary-btn" type="button" onClick={handlePrintAll} disabled={signing}>
            Imprimir todos
          </button>
          <button className="primary-btn" type="button" onClick={() => void signAllPdfs()} disabled={signing || !employees.length}>
            {signing ? 'Gerando PDF...' : 'PDF de todos'}
          </button>
        </div>
      </div>

      <div className="folha-competence-banner" role="status">
        <strong>{monthLabel(month).toUpperCase()}</strong>
        <span>Período: <b>{bounds.from}</b> → <b>{bounds.to}</b> · {bounds.lastDay} dias · {visibleEmployees.length} folha(s)</span>
        {batchProgress ? <span className="folha-batch-progress">{batchProgress}</span> : null}
        <span className="folha-live-dot" title="Atualiza sozinho a cada 25s">Ao vivo</span>
      </div>

      {error ? <p className="status-msg">{error}</p> : null}

      {visibleEmployees.map((employee) => {
        const rows = dayRowsByEmployee.get(employee.id) || [];
        return (
          <div key={employee.id} className={`timesheet-employee-block folha-block${printOnlyId && printOnlyId !== employee.id ? ' folha-print-skip' : ''}`}>
            <div className="section-heading folha-emp-heading">
              <div className="folha-print-header">
                <div className="folha-print-topbar">
                  <div className="folha-print-brand">
                    <img className="folha-print-logo" src="/espaco-progredir-logo.jpeg" alt="" />
                    <span className="folha-print-org">ESPAÇO PROGREDIR</span>
                  </div>
                  <h2 className="folha-print-title">FOLHA DE PONTO</h2>
                  <span className="folha-print-topbar-spacer" aria-hidden="true" />
                </div>
                <h3 className="folha-employee-name">{employee.name}</h3>
                <p className="folha-print-meta">
                  <span><b>Matrícula:</b> {employee.employeeNumber || "—"}</span>
                  <span><b>CPF:</b> {employee.cpf || "CPF não cadastrado"}</span>
                  <span><b>Cargo:</b> {employee.jobTitle || "—"}</span>
                </p>
                <p className="folha-print-meta">
                  <span><b>Jornada:</b> {employee.scheduleStart && employee.scheduleEnd ? employee.scheduleStart.slice(0, 5) + "–" + employee.scheduleEnd.slice(0, 5) : "Conforme escala"}</span>
                  <span><b>Competência:</b> {monthLabel(month)}</span>
                </p>
              </div>
              <div className="row-actions no-print">
                <button className="ghost-btn" type="button" onClick={() => printOnly(employee.id)} disabled={signing}>
                  Imprimir
                </button>
                <button className="primary-btn" type="button" disabled={signing} onClick={() => void signPdf(employee)}>
                  {signing ? 'Gerando...' : 'PDF assinado'}
                </button>
              </div>
            </div>
            <div className="folha-table-scroll">
              {(() => {
                // dias futuros (depois de hoje, fuso SP) não entram nos totais — mesma regra do PDF assinado
                const todayKey = brazilDateKey(new Date());
                const pastRows = rows.filter((row) => row.date <= todayKey);
                const totalWorked = pastRows.reduce((total, row) => total + (row.creditedWorked ?? 0), 0);
                const totalExpected = pastRows.reduce((total, row) => total + (row.expected ?? 0), 0);
                const totalBalance = pastRows.reduce((total, row) => total + (row.balance ?? 0), 0);
                const workedDays = pastRows.filter((row) => row.creditedWorked !== null && row.creditedWorked > 0).length;
                return (
                  <div className="folha-summary" aria-label="Resumo mensal">
                    <div><span>Dias trabalhados</span><strong>{String(workedDays).padStart(2, '0')}</strong></div>
                    <div><span>Carga diária</span><strong>{formatMinutes(rows.find((row) => row.expected !== null)?.expected ?? null)}</strong></div>
                    <div><span>Saldo do mês</span><strong className={totalBalance < 0 ? 'folha-neg' : 'folha-pos'}>{formatMinutes(totalBalance)}</strong></div>
                  </div>
                );
              })()}
              {(() => {
                const mine = ocorrencias.filter((o) => o.userId === employee.id && o.status === 'ATIVA');
                return mine.length ? <p className="small-muted no-print folha-ocorrencias" style={{ margin: '6px 0', color: '#92400e' }}>📌 Ocorrências no mês: <b>{mine.length}</b> esquecimento(s) de batida — dias {mine.map((o) => o.date.slice(8, 10)).join(', ')}</p> : null;
              })()}
              <div className="folha-legend" aria-label="Como interpretar a folha">
                <strong>Como interpretar:</strong>
                <span><b>Trab.</b> horas creditadas, incluindo abonos</span>
                <span><b>Prev.</b> horas previstas para a escala</span>
                <span><b>Falta</b> horas não cumpridas</span>
                <span><b>Saldo</b> Trab. menos Prev.</span>
                <span><b>Abono/Atestado</b> período justificado</span>
              </div>
              <table className="folha-table">
                <thead>
                  <tr>
                    <th>Data</th><th>Escala</th><th>Marcações</th><th>Trab.</th>
                    <th>Prev.</th><th>Falta</th><th>Saldo</th><th>Situação</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => {
                    const isFolga = row.schedule.startsWith('Folga');
                    const situation = row.eventLabel
                      ? row.eventLabel
                      : row.swap ? 'TROCA DE DIA'
                      : row.absent ? 'FALTA'
                      : row.incomplete ? 'INCOMPLETO'
                      : row.late ? ''
                      : isFolga ? 'FOLGA'
                      : row.punches.length ? 'OK' : '';
                    const sitClass = row.eventLabel ? 'folha-sit-abono' :
                      situation === 'FALTA' ? 'folha-sit-falta'
                      : situation === 'INCOMPLETO' ? 'folha-sit-incompleto'
                      : situation === 'FOLGA' ? 'folha-sit-folga'
                      : situation === 'OK' || situation === 'TROCA DE DIA' ? 'folha-sit-ok'
                      : '';
                    return (
                      <tr key={row.date} className={[isFolga ? 'folha-row-folga' : '', row.absent ? 'folha-row-falta' : '', row.incomplete ? 'folha-row-incompleto' : '', row.certificate ? 'folha-row-abono' : ''].filter(Boolean).join(' ')}>
                        <td className="folha-col-date"><b>{row.date.slice(8)}</b><span>{row.weekday}</span></td>
                        <td className="folha-col-scale">{row.swap?.role === 'EXTRA' ? `Troca de dia · ${row.swap.text}` : row.schedule}</td>
                        <td className="folha-col-marks">{row.punches.length ? row.punches.map((punch) => punch.type === 'DESCONSIDERADA' ? (
                          <span key={punch.id} className="folha-mark" style={{ textDecoration: 'line-through', opacity: 0.55 }} title="Batida duplicada desconsiderada pelo sistema (não entra nas horas; original gravada)">{formatTime(punch.timestamp)} dup.</span>
                        ) : (
                          <span key={punch.id} className="folha-mark">{formatTime(punch.timestamp)} {typeLabels[punch.type] || punch.type}</span>
                        )) : row.swap?.role === 'MISSED' ? <span style={{ color: '#667085' }}>— {row.swap.text} —</span> : '—'}</td>
                        <td>{formatMinutes(row.creditedWorked)}</td>
                        <td>{formatMinutes(row.expected)}</td>
                        <td>{formatMinutes(row.missing)}</td>
                        <td className={row.balance !== null && row.balance < 0 ? 'folha-neg' : row.balance !== null && row.balance > 0 ? 'folha-pos' : ''}>{formatMinutes(row.balance)}</td>
                                                <td className="folha-col-sit">
                          {row.eventLabel ? (
                            <span className="folha-sit folha-sit-abono folha-sit-detail">
                              <b>{row.eventLabel}</b>
                              {row.eventTime ? <small>{row.eventTime}</small> : null}
                            </span>
                          ) : situation ? <span className={`folha-sit ${sitClass}`}>{situation}</span> : '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                {(() => {
                  const totalWorked = rows.reduce((s, r) => s + (r.creditedWorked ?? 0), 0);
                  const totalExpected = rows.reduce((s, r) => s + (r.expected ?? 0), 0);
                  const totalMissing = rows.reduce((s, r) => s + (r.missing ?? 0), 0);
                  const totalBalance = rows.reduce((s, r) => s + (r.balance ?? 0), 0);
                  return (
                    <tfoot className="folha-tfoot">
                      <tr>
                        <td className="folha-tfoot-label" colSpan={3}>Totais do mês</td>
                        <td>{formatMinutes(totalWorked)}</td>
                        <td>{formatMinutes(totalExpected)}</td>
                        <td>{formatMinutes(totalMissing)}</td>
                        <td className={totalBalance < 0 ? 'folha-neg' : totalBalance > 0 ? 'folha-pos' : ''}>{formatMinutes(totalBalance)}</td>
                        <td></td>
                      </tr>
                    </tfoot>
                  );
                })()}
              </table>
              {(() => {
                const totalWorked = rows.reduce((total, row) => total + (row.creditedWorked ?? 0), 0);
                const totalExpected = rows.reduce((total, row) => total + (row.expected ?? 0), 0);
                return (
                  <div className="folha-total-row" aria-label="Totais mensais">
                    <span />
                    <span />
                    <span />
                    <strong>Total: {formatMinutes(totalWorked)}</strong>
                    <strong>Total: {formatMinutes(totalExpected)}</strong>
                    <span />
                    <span />
                    <span />
                  </div>
                );
              })()}
            </div>
            <div className="signature-area">
              <div className="signature-block institution-signature-block">
                {signatureData ? <img className="institution-signature" src={signatureData} alt="Assinatura digital do Espaço Progredir" /> : null}
                <div className="signature-certificate-block">
                  <strong>✓ Assinado digitalmente por ESPAÇO PROGREDIR</strong>
                  <span>Certificado digital A1 · CNPJ 05.553.848/0001-61</span>
                </div>
                <div className="signature-line">Assinatura digital do Espaço Progredir</div>
              </div>
              <div className="signature-block employee-signature-block">
                <div className="signature-spacer" aria-hidden="true" />
                <div className="signature-line">Assinatura do colaborador</div>
              </div>
            </div>
          </div>
        );
      })}
    </section>
  );
}
