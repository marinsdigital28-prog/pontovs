import { describe, expect, it } from 'vitest';
import { buildTimesheetRows } from '../lib/timesheet-rows';

// Joyce 26/11/2026 (quinta, fora da escala SEG/TER/SEX): gestor lançou atestado "Outro" de dia inteiro para registrar a troca.
// (no teste, minutos cheios: 3:36 + 3:39 = 7:15; na base real, com segundos, dá 7:14.)
// O atestado não abona nada num dia sem previsto; as batidas não podem sumir da folha.
const employee = { id: 'j', name: 'J', employeeNumber: '1811', workDays: 'SEG,TER,SEX', scheduleStart: '08:00', scheduleEnd: '17:00', scheduleByDay: null, profileJson: null } as any;
const at = (t: string) => new Date(`2026-11-26T${t}:00-03:00`);
const punches = [
  { type: 'ENTRADA', timestamp: at('08:24'), origin: 'WEB' },
  { type: 'INTERVALO', timestamp: at('12:00'), origin: 'ADJUSTED' },
  { type: 'RETORNO', timestamp: at('13:01'), origin: 'ADJUSTED' },
  { type: 'SAIDA', timestamp: at('16:40'), origin: 'WEB' },
] as any;
const outro = { type: 'OUTRO', startDate: new Date('2026-11-26T12:00:00Z'), endDate: new Date('2026-11-26T12:00:00Z'), startTime: null, endTime: null, hoursPerDayMinutes: null, status: 'ATIVO', origin: null } as any;

describe('atestado de dia inteiro em dia fora da escala', () => {
  it('não esconde as batidas: o dia trabalhado entra na folha', () => {
    const { rows } = buildTimesheetRows({ employee, punches, certificates: [outro], requests: [], month: '2026-11', today: '2026-12-01' });
    const r = rows.find((x) => x.date === '2026-11-26')!;
    expect([r.entrada?.time, r.intervalo?.time, r.retorno?.time, r.saida?.time]).toEqual(['08:24', '12:00', '13:01', '16:40']);
    expect(r.worked).toBe(7 * 60 + 15);
    expect(r.expected).toBeNull();
    expect(r.balance).toBe(7 * 60 + 15);
  });
  it('em dia da escala o atestado de dia inteiro continua igual (abona o dia, batidas fora do cálculo)', () => {
    const tue = punches.map((p: any) => ({ ...p, timestamp: new Date(p.timestamp.getTime() - 2 * 864e5) }));
    const cert = { ...outro, startDate: new Date('2026-11-24T12:00:00Z'), endDate: new Date('2026-11-24T12:00:00Z') };
    const { rows } = buildTimesheetRows({ employee, punches: tue, certificates: [cert], requests: [], month: '2026-11', today: '2026-12-01' });
    const r = rows.find((x) => x.date === '2026-11-24')!;
    expect(r.entrada).toBeNull();
    expect(r.justified).toBe(8 * 60);
    expect(r.balance).toBe(0);
  });
});

describe('troca de dia lançada pelo gestor (pedido TROCA_DIA aprovado e lançado)', () => {
  const tue = new Date('2026-11-03T12:00:00Z'); const thu = new Date('2026-11-26T12:00:00Z');
  const troca = { type: 'TROCA_DIA', status: 'APROVADO', startDate: tue, endDate: thu, reason: 'Troca de dia', launchedAt: new Date('2026-12-01T15:00:00Z') } as any;
  it('tira a falta do dia da grade e leva o previsto para o dia em que veio; saldo do mês igual', () => {
    const before = buildTimesheetRows({ employee, punches, certificates: [], requests: [], month: '2026-11', today: '2026-12-01' });
    const after = buildTimesheetRows({ employee, punches, certificates: [], requests: [troca], month: '2026-11', today: '2026-12-01' });
    const m = after.rows.find((x) => x.date === '2026-11-03')!; const e = after.rows.find((x) => x.date === '2026-11-26')!;
    expect(m.situation).toBe('Troca de dia'); expect(m.expected).toBe(0); expect(m.missing).toBe(0); expect(m.balance).toBe(0);
    expect(m.swap?.role).toBe('MISSED');
    expect(e.swap?.role).toBe('EXTRA'); expect(e.expected).toBe(480); expect(e.worked).toBe(435); expect(e.balance).toBe(435 - 480);
    expect(after.totals.balance).toBe(before.totals.balance);
    expect(after.totals.expected).toBe(before.totals.expected);
    expect(after.totals.missing).toBe(before.totals.missing - 480 + 45);
    expect(after.totals.absences).toBe(before.totals.absences - 1);
  });
  it('pedido não lançado na folha não muda nada', () => {
    const a = buildTimesheetRows({ employee, punches, certificates: [], requests: [], month: '2026-11', today: '2026-12-01' });
    const b = buildTimesheetRows({ employee, punches, certificates: [], requests: [{ ...troca, launchedAt: null }], month: '2026-11', today: '2026-12-01' });
    expect(b).toEqual(a);
  });
});

describe('evento externo lançado pelo gestor (TRABALHO_EXTERNO_HORAS, origem EVENTO_EXTERNO)', () => {
  // Cássio 26/11 (quinta da escala 07:30–16:30): entrada 06:33, saída 12:48; evento externo 12:48–16:30.
  const emp = { ...employee, workDays: 'SEG,TER,QUA,QUI,SEX', scheduleStart: '07:30', scheduleEnd: '16:30' };
  const ps = [{ type: 'ENTRADA', timestamp: at('06:33'), origin: 'WEB' }, { type: 'SAIDA', timestamp: at('12:48'), origin: 'ADJUSTED' }] as any;
  const ev = { type: 'TRABALHO_EXTERNO_HORAS', startDate: new Date('2026-11-26T12:00:00Z'), endDate: new Date('2026-11-26T12:00:00Z'), startTime: '12:48', endTime: '16:30', hoursPerDayMinutes: null, status: 'ATIVO', origin: 'EVENTO_EXTERNO' } as any;
  it('mantém as batidas e abona só o que falta do previsto', () => {
    const r = buildTimesheetRows({ employee: emp, punches: ps, certificates: [ev], requests: [], month: '2026-11', today: '2026-12-01' }).rows.find((x) => x.date === '2026-11-26')!;
    expect(r.entrada?.time).toBe('06:33'); expect(r.saida?.time).toBe('12:48');
    expect(r.worked).toBe(6 * 60 + 15); expect(r.justified).toBe(105); expect(r.balance).toBe(0);
    expect(r.situation).toContain('Evento externo');
  });
  it('dia já completo: evento externo não gera hora a mais', () => {
    const full = [...ps.slice(0, 1), { type: 'SAIDA', timestamp: at('16:40'), origin: 'WEB' }] as any;
    const r = buildTimesheetRows({ employee: emp, punches: full, certificates: [{ ...ev, startTime: '16:00', endTime: '17:00' }], requests: [], month: '2026-11', today: '2026-12-01' }).rows.find((x) => x.date === '2026-11-26')!;
    expect(r.justified).toBe(0); expect(r.worked).toBe(10 * 60 + 7);
  });
});
