import { cleanText, exactTime, hasTime, localDay, likelyOwn, matchOwn, matchSums, OwnMovement, pairTransfers, pickBalance, readTransactions, suggestCategory, titleOf } from './bank.rules';

const tx = (x: any = {}) => ({ transaction_amount: { amount: '12.50', currency: 'EUR' }, credit_debit_indicator: 'DBIT', status: 'BOOK', booking_date: '2026-03-10', creditor: { name: 'Super Muestra' }, ...x });
const own = (x: Partial<OwnMovement> = {}): OwnMovement => ({ id: 1, type: 'expense', amount: 12.5, date: new Date('2026-03-10T10:00:00Z'), description: 'Super', walletId: 1, fromWalletId: null, toWalletId: null, categoryId: 7, subcategoryId: null, ...x });
const bank = (x: any = {}) => ({ id: 100, walletId: 1, type: 'expense', amount: 12.5, date: new Date('2026-03-11T12:00:00Z'), text: 'Super Muestra', ...x });

describe('reglas del banco', () => {
  it('borra tarjetas y cuentas del texto', () => {
    const t = cleanText(['Super Muestra', 'COMPRA TARJ. 5402XXXXXXXX1234 SUPER MUESTRA', 'ES91 2100 0418 4502 0005 1332']);
    expect(t).toContain('Super Muestra');
    expect(t).not.toMatch(/5402|1234|2100|1332/);
  });
  it('enseña un nombre corto y sin gritar', () => {
    expect(titleOf('SUPER ÑANDÚ S.L. · COMPRA')).toBe('Super Ñandú S.L.');
    expect(titleOf('iTienda · x')).toBe('iTienda');
  });
  it('ignora lo pendiente y lo ilegible, y no confunde dos cargos iguales con uno', () => {
    expect(readTransactions([tx({ status: 'PDNG' }), tx({ transaction_amount: { amount: 'x', currency: 'EUR' } }), tx({ booking_date: null })])).toEqual([]);
    const twice = readTransactions([tx(), tx()]);
    expect(new Set(twice.map((m) => m.key)).size).toBe(2);
    expect(readTransactions([tx(), tx()]).map((m) => m.key)).toEqual(twice.map((m) => m.key));
    expect(readTransactions([tx({ entry_reference: 'A' }), tx({ entry_reference: 'A' })])).toHaveLength(1);
  });
  it('une con lo ya apuntado una sola vez, por cuenta, importe y fecha', () => {
    expect([...matchOwn([bank(), bank({ id: 101 })], [own()])]).toEqual([[100, 1]]);
    expect(matchOwn([bank()], [own({ walletId: 2 })]).size).toBe(0);
    expect(matchOwn([bank()], [own({ amount: 12.4 })]).size).toBe(0);
    expect(matchOwn([bank()], [own({ date: new Date('2026-03-01T10:00:00Z') })]).size).toBe(0);
    expect(matchOwn([bank({ walletId: null })], [own()]).size).toBe(0);
    expect(matchOwn([bank()], [own()], ['1:1']).size).toBe(0);
  });
  it('un traspaso cubre las dos cuentas', () => {
    const t = own({ type: 'transfer', walletId: null, fromWalletId: 1, toWalletId: 2 });
    expect(matchOwn([bank(), bank({ id: 101, walletId: 2, type: 'income' })], [t]).size).toBe(2);
    expect(matchOwn([bank({ type: 'income' })], [t]).size).toBe(0);
  });
  it('reconoce un traspaso entre tus cuentas, y no adivina si hay dudas', () => {
    const into = bank({ id: 101, walletId: 2, type: 'income' });
    expect(pairTransfers([bank(), into]).get(100)).toBe(101);
    expect(pairTransfers([bank(), into, { ...into, id: 102 }]).size).toBe(0);
  });
  it('sugiere categoría solo si está clara', () => {
    expect(suggestCategory(bank(), [own()])).toEqual({ categoryId: 7, subcategoryId: null });
    expect(suggestCategory(bank(), [own({ description: 'Cine' })])).toBeNull();
    expect(suggestCategory(bank(), [own(), own({ categoryId: 8 })])).toBeNull();
    expect(suggestCategory(bank({ text: 'XZ Ejemplo' }), [], [{ type: 'expense', text: 'XZ EJEMPLO 12345', categoryId: 9, subcategoryId: 90 }])).toEqual({ categoryId: 9, subcategoryId: 90 });
  });
  it('compara con el saldo contable', () => {
    const b = (balance_type: string, amount: string, currency = 'EUR') => ({ balance_type, balance_amount: { amount, currency } });
    expect(pickBalance([b('ITAV', '90'), b('CLBD', '100.10')], 'EUR')).toBe(100.1);
    expect(pickBalance([b('CLBD', '1', 'USD')], 'EUR')).toBeNull();
  });
  it('reconoce varias compras del mismo sitio apuntadas juntas, sin adivinar', () => {
    const a = bank({ id: 1, amount: 4.77, text: 'Super Muestra' });
    const b = bank({ id: 2, amount: 0.25, text: 'SUPER MUESTRA' });
    expect([...matchSums([a, b], [own({ amount: 5.02, description: '' })])]).toEqual([[1, 1], [2, 1]]);
    expect(matchSums([a, { ...b, text: 'Bar Ejemplo' }], [own({ amount: 5.02 })]).size).toBe(0);
    expect(matchSums([a, b], [own({ amount: 5.03 })]).size).toBe(0);
    expect(matchSums([a, b, { ...b, id: 3 }], [own({ amount: 5.02 })]).size).toBe(0);
    expect(matchSums([a, b], [own({ amount: 5.02, walletId: 2 })]).size).toBe(0);
  });
  it('da pistas de lo que ya está apuntado de otra forma', () => {
    const kind = (b: any[], o: OwnMovement[]) => likelyOwn(b, o).get(b[0].id)?.kind;
    const bar = bank({ id: 101, amount: 7.5, text: 'Bar Ejemplo' });
    expect(kind([bank(), bar], [own({ amount: 20 })])).toBe('sum');
    expect(likelyOwn([bank(), bar], [own({ amount: 20 })]).get(101)).toEqual({ kind: 'sum', with: [100], own: [1] });
    expect(kind([bank()], [own({ date: new Date('2026-03-20T10:00:00Z') })])).toBe('late');
    expect(kind([bank()], [own({ walletId: 2 })])).toBe('wallet');
    expect(kind([bank()], [own({ amount: 10 }), own({ id: 2, amount: 2.5 })])).toBe('split');
    expect(kind([bank()], [own({ amount: 13 })])).toBe('close');
    expect(kind([bank({ amount: 30 }), bank({ id: 102, type: 'income', amount: 15, text: 'Persona Muestra' })], [own({ amount: 15 })])).toBe('net');
    expect(kind([bank()], [own({ amount: 14 })])).toBeUndefined();
    // Un apunte no puede explicar dos movimientos.
    expect(likelyOwn([bank(), bank({ id: 101 })], [own({ walletId: 2 })]).size).toBe(1);
  });
  it('saca la hora del identificador de Revolut solo si cuadra con el día del banco', () => {
    const id = (iso: string, v = 'a') => `${Math.floor(Date.parse(iso) / 1000).toString(16)}-2e74-${v}06d-ab61-0123456789ab`;
    const at = exactTime(tx({ entry_reference: id('2026-03-09T23:30:05Z') }));
    expect(at?.toISOString()).toBe('2026-03-09T23:30:05.000Z');
    expect(localDay(at!)).toBe('2026-03-10');
    expect(exactTime(tx({ entry_reference: id('2026-03-04T10:00:00Z') }))).toBeNull();
    expect(exactTime(tx({ entry_reference: id('2026-03-10T10:00:00Z', '4') }))).toBeNull();
    expect(exactTime(tx({ entry_reference: '5561990681' }))).toBeNull();
    expect(exactTime(tx({ transaction_id: id('2026-03-10T10:00:00Z') }))).not.toBeNull();
    expect(hasTime(new Date('2026-03-10T12:00:00Z'))).toBe(false);
    expect(readTransactions([tx({ entry_reference: id('2026-03-10T10:00:00Z') })])[0]).toMatchObject({ date: '2026-03-10', at: new Date('2026-03-10T10:00:00Z') });
  });
});
