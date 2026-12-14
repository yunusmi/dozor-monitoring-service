// On-call (T-060, API.md "Дежурства, правила, уведомления"): schedules, overrides, swap requests, vacations, escalation policies and
// their simulation. See README.md here for the rules, the gaps of the contract and the open questions.
import { Module } from '@nestjs/common';
import { uuidv7 } from '@dozor/database/client';
import { PoliciesController } from './policies.controller.ts';
import { SchedulesController } from './schedules.controller.ts';
import { ShiftController } from './shift.controller.ts';
import { SwapsController } from './swaps.controller.ts';
import { sqlOnCallStore } from './store.ts';
import { ONCALL_STORE } from './tokens.ts';

@Module({ controllers: [SchedulesController, PoliciesController, ShiftController, SwapsController], providers: [{ provide: ONCALL_STORE, useValue: sqlOnCallStore(() => uuidv7()) }] })
class OnCallModule {}

export const apiModule = { name: 'oncall', module: OnCallModule };
