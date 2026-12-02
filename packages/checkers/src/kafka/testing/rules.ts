// Test code only. Not a recommendation: the owner decides these (Q-59).
import { OUTCOMES } from '../../node/shared/testing/rules.ts';
import type { KafkaRules } from '../kafka.ts';

export const RULES: KafkaRules = {
  atThreshold: 'fails',
  underReplicated: 'report',
  expiredOffsets: 'count',
  missingOffset: 'no_data',
  groupsWithoutOffsets: 'no_data',
  noGroups: 'no_data',
  allowPlainWithoutTls: false,
  allowScramWithoutTls: true,
  outcomes: OUTCOMES,
};
