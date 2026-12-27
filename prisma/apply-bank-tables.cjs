// Añade una sola vez las tablas de bancos con la conexión normal del servidor.
// `prisma db execute` se queda colgado con el pooler de Supabase; esto no.
const { readFileSync } = require('fs');
const { join } = require('path');
const { PrismaClient } = require('@prisma/client');

const stop = setTimeout(() => { console.error('Bancos: sin respuesta de la base en 60 s'); process.exit(1); }, 60_000);
(async () => {
  const db = new PrismaClient();
  const ready = async () => (await db.$queryRawUnsafe(`select (to_regclass('"BankMovement"') is not null and exists(select 1 from information_schema.columns where table_schema=current_schema() and table_name='NotificationPreference' and column_name='bankAlerts')) as ok`))[0].ok;
  if (await ready()) console.log('Bancos: las tablas ya estaban');
  else {
    const sql = readFileSync(join(__dirname, 'migrations/20261227100000_bank_proposals/migration.sql'), 'utf8');
    // Un único bloque: o entra todo o no entra nada, y no espera más de 5 s a otra consulta.
    await db.$executeRawUnsafe(`DO $bank$ BEGIN SET LOCAL lock_timeout = '5s';\n${sql}\nEND $bank$`);
    if (!(await ready())) throw new Error('las tablas no aparecen');
    console.log('Bancos: tablas añadidas');
  }
  await db.$disconnect();
  clearTimeout(stop);
})().catch((error) => { console.error('Bancos: no se han podido añadir las tablas.', error.code ?? '', String(error.meta?.message ?? error.message).slice(0, 300)); process.exit(1); });
