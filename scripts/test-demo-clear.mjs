#!/usr/bin/env node
/**
 * Test clearDemoSeed(): the first-boot demo seed is removed, real rows survive,
 * and a second call is a no-op. Spawns tsx to import src/db.ts (TypeScript)
 * against a temp DB. Run: npm run test:democlear
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url)) + '/..';
const DB = `/tmp/ig-demo-clear-${process.pid}.db`;
for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch { /* fresh */ } }

const prog = `
import { initDb, clearDemoSeed, getDb, insertOrder } from './src/db.ts';
initDb({ seedPassword: 'x' });
const db = getDb();
const count = (t) => db.prepare('SELECT COUNT(*) AS n FROM ' + t).get().n;
console.log('seeded comments=' + count('comments') + ' convs=' + count('conversations') + ' orders=' + count('orders') + ' products=' + count('products') + ' hq=' + count('human_queue'));
// A REAL row must survive the clear:
insertOrder({ id: 'ord-real-1', customer: 'real.c', sender: 'cust-real-1', productId: 'abaya-classic-black', productName: 'Classic Black Abaya', size: 'M', city: 'Riyadh', name: 'Real', phone: '+966500000009', price: 620, status: 'new', createdAt: new Date().toISOString() });
const cleared = clearDemoSeed();
console.log('cleared=' + JSON.stringify(cleared));
const ok = cleared.comments === 12 && cleared.conversations === 9 && cleared.orders === 5
  && cleared.humanQueue === 2 && cleared.products === 6 && cleared.storeInfo === 1
  && count('orders') === 1 && count('comments') === 0 && count('products') === 0 && count('conversations') === 0;
const cleared2 = clearDemoSeed();
console.log('second clear=' + JSON.stringify(cleared2) + ' orders left=' + count('orders'));
if (!ok || Object.values(cleared2).some((v) => v !== 0) || count('orders') !== 1) { console.error('FAIL'); process.exit(1); }
console.log('PASS demo seed cleared, real order survived, second clear is a no-op');
`;

const r = spawnSync('npx', ['tsx', '--eval', prog], {
  cwd: root,
  env: { ...process.env, DB_PATH: DB },
  encoding: 'utf-8',
});
process.stdout.write(r.stdout ?? '');
process.stderr.write(r.stderr ?? '');
for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
if (r.status !== 0) {
  console.error('❌ DEMO-CLEAR TEST FAILED');
  process.exit(1);
}
console.log('✅ DEMO-CLEAR TEST PASSED');
