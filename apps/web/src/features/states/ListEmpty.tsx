import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { BellSimpleSlash } from '@phosphor-icons/react/dist/ssr/BellSimpleSlash';
import { CalendarBlank } from '@phosphor-icons/react/dist/ssr/CalendarBlank';
import { Cpu } from '@phosphor-icons/react/dist/ssr/Cpu';
import { Cube } from '@phosphor-icons/react/dist/ssr/Cube';
import { MagnifyingGlass } from '@phosphor-icons/react/dist/ssr/MagnifyingGlass';
import { Sun } from '@phosphor-icons/react/dist/ssr/Sun';
import { useNavigate } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { useSession } from '../../app/services';
import { hasRole, type Role } from '../../app/session/types';
import { messages } from './messages';
import './states.css';

/** The lists of the panel that can be empty (X7). */
export type EmptyKind = 'services' | 'incidents' | 'schedules' | 'agents' | 'channels' | 'search';

interface KindDef {
  readonly icon: ReactNode;
  readonly title: 'emptyServicesTitle' | 'emptyIncidentsTitle' | 'emptySchedulesTitle' | 'emptyAgentsTitle' | 'emptyChannelsTitle' | 'emptySearchTitle';
  readonly text: 'emptyServicesText' | 'emptyIncidentsText' | 'emptySchedulesText' | 'emptyAgentsText' | 'emptyChannelsText' | 'emptySearchText';
  readonly cta: 'emptyServicesCta' | 'emptyIncidentsCta' | 'emptySchedulesCta' | 'emptyAgentsCta' | 'emptyChannelsCta' | 'emptySearchCta';
  /** What to say to a member who may not take the step; absent: everybody may. */
  readonly noRight?: 'emptyServicesNoRight' | 'emptySchedulesNoRight' | 'emptyAgentsNoRight';
  /** The lowest role the next step is offered to. The server decides again when the step is taken. */
  readonly minRole: Role;
  /** Needs a member without an environment restriction (Q-39, Q-51). */
  readonly unrestrictedScope?: boolean;
  /**
   * Path of the screen of the next step: a REGISTERED route of another feature (routes.test.ts checks it against the real
   * feature set). Absent: the step has no screen of its own, and the button shows only when the caller gives `onAction`.
   */
  readonly to?: string;
}

// The roles are the assumed ones, to be confirmed with the owner: adding a service/check = engineer (BUSINESS_LOGIC 1), schedules and
// agents = administrator, schedules = engineer (BUSINESS_LOGIC 1) and they need an unrestricted scope like every company-level setting (Q-39). Notification channels of the
// person and incident history are for everybody.
// T-375 D5: no route `/schedules/new`, `/agents/new` or `/incidents/history` exists. An agent is connected by the dialog of the agents page
// (its «Подключить агента»), so the step opens that page (company-level: unrestricted scope, like the route). A schedule is created by
// the new-schedule dialog of the on-call page (T-386, POST /schedules), which is not a route: that page passes `onAction` (no `to` here,
// so a caller without the dialog shows no button). The incident history is a view of the incidents page, switched by that page itself
// (`onAction`).
export const EMPTY_KINDS: Readonly<Record<EmptyKind, KindDef>> = {
  services: { icon: <Cube size={30} />, title: 'emptyServicesTitle', text: 'emptyServicesText', cta: 'emptyServicesCta', noRight: 'emptyServicesNoRight', minRole: 'engineer', to: '/services/new' },
  incidents: { icon: <Sun size={30} />, title: 'emptyIncidentsTitle', text: 'emptyIncidentsText', cta: 'emptyIncidentsCta', minRole: 'viewer' },
  schedules: { icon: <CalendarBlank size={30} />, title: 'emptySchedulesTitle', text: 'emptySchedulesText', cta: 'emptySchedulesCta', noRight: 'emptySchedulesNoRight', minRole: 'engineer', unrestrictedScope: true },
  agents: { icon: <Cpu size={30} />, title: 'emptyAgentsTitle', text: 'emptyAgentsText', cta: 'emptyAgentsCta', noRight: 'emptyAgentsNoRight', minRole: 'admin', unrestrictedScope: true, to: '/agents' },
  channels: { icon: <BellSimpleSlash size={30} />, title: 'emptyChannelsTitle', text: 'emptyChannelsText', cta: 'emptyChannelsCta', minRole: 'viewer', to: '/profile' },
  search: { icon: <MagnifyingGlass size={30} />, title: 'emptySearchTitle', text: 'emptySearchText', cta: 'emptySearchCta', minRole: 'viewer' },
};

export interface ListEmptyProps {
  kind: EmptyKind;
  /** Instead of the default route (`search`: reset the filters). */
  onAction?: () => void;
  /** Extra line after the text, already translated (incidents: "the last one was closed 2 days ago in 22 minutes"). */
  note?: ReactNode;
  headingLevel?: 2 | 3 | 4;
}

/** X7: what an empty list says and the one next step this member may take (no button when the role does not allow it). */
export function ListEmpty({ kind, onAction, note, headingLevel = 2 }: ListEmptyProps) {
  const t = messages.useT();
  const navigate = useNavigate();
  const { company } = useSession();
  const def = EMPTY_KINDS[kind];
  const allowed = hasRole(company?.role, def.minRole) && (def.unrestrictedScope !== true || company?.unrestrictedScope === true);
  const step = onAction ?? (def.to === undefined ? undefined : () => { void navigate({ to: def.to ?? '/' }); });
  const showStep = allowed && step !== undefined;
  const text = !allowed && def.noRight !== undefined ? t(def.noRight) : t(def.text);
  return (
    <EmptyState
      className="states-empty"
      icon={def.icon}
      titleLevel={headingLevel}
      title={t(def.title)}
      description={
        <>
          {text}
          {note !== undefined && <span className="states-note">{note}</span>}
        </>
      }
      action={showStep ? <Button variant="secondary" onClick={step}>{t(def.cta)}</Button> : undefined}
    />
  );
}
