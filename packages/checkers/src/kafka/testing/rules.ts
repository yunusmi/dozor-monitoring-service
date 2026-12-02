// Test code only. Not a recommendation: the owner decides these (Q-59).
import { OUTCOMES } from '../../node/shared/testing/rules.ts';
import type { KafkaRules } from '../kafka.ts';

export const RULES: KafkaRules = {
  minBrokers: 1,
  atThreshold: 'fails',
  criticalLag: null,
  underReplicated: 'report',
  expiredOffsets: 'count',
  missingOffset: 'no_data',
  groupsWithoutOffsets: 'no_data',
  noGroups: 'no_data',
  authWithoutSasl: 'refuse',
  allowPlainWithoutTls: false,
  allowScramWithoutTls: true,
  outcomes: OUTCOMES,
};
