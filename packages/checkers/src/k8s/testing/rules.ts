// Test code only. Not a recommendation: the owner decides these (Q-59).
import { OUTCOMES } from '../../node/shared/testing/rules.ts';
import type { K8sRules } from '../k8s.ts';

export const RULES: K8sRules = {
  minReadyPct: 100,
  readyScope: 'each',
  restartScope: 'pod',
  restartsAtLimit: 'passes',
  withoutDeployments: 'pods',
  scaledToZero: 'ok',
  nothingSelected: 'no_data',
  deploymentSelector: null,
  failedPods: 'count',
  succeededPods: 'ignore',
  terminatingPods: 'ignore',
  ephemeralContainers: 'ignore',
  outcomes: OUTCOMES,
};
