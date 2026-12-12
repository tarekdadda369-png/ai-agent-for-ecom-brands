/**
 * human.ts — the human queue. Anything the agent must not decide alone
 * (refunds, complaints, discounts, suspicious orders, failed sends) lands
 * here and shows on the dashboard. Never silently dropped.
 */
import { insertHuman } from '../db.js';

export type HumanType = 'refund' | 'complaint' | 'custom' | 'other';

export function flagHuman(sender: string, text: string, type: HumanType, reason: string, username = ''): void {
  insertHuman({ type, sender, username: username || sender, text, reason });
}
