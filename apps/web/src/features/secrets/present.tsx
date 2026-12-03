import { Certificate } from '@phosphor-icons/react/dist/ssr/Certificate';
import { Key } from '@phosphor-icons/react/dist/ssr/Key';
import { Password } from '@phosphor-icons/react/dist/ssr/Password';
import { UserCircle } from '@phosphor-icons/react/dist/ssr/UserCircle';
import type { ReactNode } from 'react';
import type { MessageKey } from './draft';

export const TYPE_OPTIONS = ['password', 'login', 'token', 'ca_cert'] as const;

export function typeLabelKey(type: string): MessageKey {
  switch (type) {
    case 'password': return 'typePassword';
    case 'login': return 'typeLogin';
    case 'token': return 'typeToken';
    case 'ca_cert': return 'typeCaCert';
    default: return 'typeUnknown';
  }
}

export function typeIcon(type: string): ReactNode {
  const props = { size: 17, 'aria-hidden': true } as const;
  switch (type) {
    case 'login': return <UserCircle {...props} />;
    case 'token': return <Key {...props} />;
    case 'ca_cert': return <Certificate {...props} />;
    default: return <Password {...props} />;
  }
}
