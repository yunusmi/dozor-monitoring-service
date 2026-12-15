// The X8 banner route is company-wide like the channels list (T-301, T-303 review): a member limited to some environments is refused.
import { actionReach } from '@dozor/core/config';
import { describe, expect, it } from 'vitest';
import { channelsDeliveryStats, channelsList } from '../channels/index.ts';
import { telegramProblems } from './index.ts';

describe('telegram.problems', () => {
  it('has the action of the channels list, and that action reaches the whole company (no limited member)', () => {
    expect(telegramProblems.action).toBe(channelsList.action);
    expect(telegramProblems.action).toBe(channelsDeliveryStats.action);
    expect(actionReach(telegramProblems.action ?? '')).toBe('company');
  });
});
