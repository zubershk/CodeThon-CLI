import type { CommandResult } from '@codethon/shared-types';
import { ApprovalRuleStore } from '../utils/approval-rules';
import { logger } from '../utils';

/**
 * Inspect/revoke saved approval rules (#124): `ct approvals [list]`,
 * `ct approvals revoke <rule-id>`. REPL dispatch spreads word args
 * (same dual-shape entry as `sessions`), so signatures accept either
 * a CLI args array or spread strings.
 */
export async function approvalsCommand(...args: unknown[]): Promise<CommandResult> {
  const words = args.flatMap((a) => (Array.isArray(a) ? a.map(String) : typeof a === 'string' ? [a] : []));
  const store = new ApprovalRuleStore();
  const [sub, target] = words;

  if (sub === 'revoke') {
    if (!target) {
      logger.warn('Usage: ct approvals revoke <rule-id>');
      return { success: false, message: 'Missing rule id' };
    }
    if (!store.revoke(target)) {
      logger.warn(`No such approval rule: ${target}`);
      return { success: false, message: `No such approval rule: ${target}` };
    }
    logger.info(`Revoked approval rule ${target}.`);
    return { success: true, message: `Revoked ${target}`, data: { revoked: target } };
  }

  if (sub && sub !== 'list') {
    logger.warn(`Unknown approvals subcommand: ${sub}. Usage: ct approvals [list|revoke <rule-id>]`);
    return { success: false, message: `Unknown approvals subcommand: ${sub}` };
  }

  const rules = store.visibleRules();
  if (!rules.length) {
    logger.info('No saved approval rules for this project. Approve a prompt with "always" during a run to save one.');
    return { success: true, message: 'No saved approval rules', data: { rules: [] } };
  }
  logger.info(`Saved approval rules (${rules.length}):`);
  for (const r of rules) {
    logger.info(`  ${r.id}  ${r.decision}  ${r.tool}${r.pattern ? `  ${r.pattern}` : ''}  (${r.scope})`);
  }
  return { success: true, message: `${rules.length} approval rule(s)`, data: { rules } };
}
