import { CalendarDots } from '@phosphor-icons/react/dist/ssr/CalendarDots';
import { Cube } from '@phosphor-icons/react/dist/ssr/Cube';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Pulse } from '@phosphor-icons/react/dist/ssr/Pulse';
import { Siren } from '@phosphor-icons/react/dist/ssr/Siren';
import type { ReactNode } from 'react';
import type { GroupId } from './useSearchRows';

export const ICONS: Record<GroupId, ReactNode> = {
  service: <Cube size={17} />,
  incident: <Siren size={17} />,
  check: <Pulse size={17} />,
  schedule: <CalendarDots size={17} />,
  action: <Plus size={17} />,
};

