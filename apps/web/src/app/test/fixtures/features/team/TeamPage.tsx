import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { queryKey } from '../../../../api/keys';
import { useSession } from '../../../../services';

/** What the "server" answers for the admin page; a test changes it to play another account. */
export const teamData = { value: 'secret of alice', fetches: 0 };

/** An admin page with observed data and local state: what a change of account or role must not leave on screen. */
export default function TeamPage() {
  const { company } = useSession();
  const [draft, setDraft] = useState('');
  const query = useQuery({
    queryKey: queryKey({ orgId: company?.id ?? '', envId: null }, 'team', 'secret'),
    queryFn: () => {
      teamData.fetches += 1;
      return Promise.resolve(teamData.value);
    },
  });
  return (
    <>
      <h1>Team page</h1>
      <p data-testid="secret">{query.data ?? ''}</p>
      <label>
        Draft
        <input value={draft} onChange={(e) => { setDraft(e.target.value); }} />
      </label>
    </>
  );
}
