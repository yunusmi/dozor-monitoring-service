'use strict';
// Teams on an invite (T-249, Q-62 9: "an invite may name teams (optional), as A5 shows"). A team is a free label, as in
// memberships.teams (0001-02): no table of teams, no reference, so nothing about a team can be deleted between the invite and its
// acceptance. The column has the CHECK of memberships_teams_check word for word (at most 20 labels, each 1 to 80 characters and not
// blank), so every invite's teams fit the membership the acceptance inserts with them. Repeats are collapsed by the API before the insert
// (uniqueTeams of apps/api/src/modules/orgs), as for a member PATCH; the database does not refuse them, as for memberships.
// The app gets INSERT (teams) only: the teams of an invite are fixed when it is made, like its role (a resend inserts the row again with
// the same teams). SELECT is the table grant of 0001-02.
//
// DEPLOY NOTE: ADD COLUMN with a constant default changes no row, but the new CHECK reads the whole of invites under ACCESS EXCLUSIVE
// until the commit (a small table: pending and expired invites of the companies, used ones for 90 days at most, Q-62 3). Readers and
// writers of invites wait meanwhile: the API's invite routes and the acceptance, the worker's invite letters and its janitor. Its own lock
// wait over 10 s (55P03) fails it with nothing changed: run it again.
// Deploy order: this migration, then the API and the worker (both load the Invite model of @dozor/database, which now names the column:
// a new build on the old schema fails every read of an invite with 42703). The code of before works on the new schema: its inserts leave
// teams to the default '{}'.
// Rollback: the API and the worker of before first, then down. down drops the column with the teams of the invites not yet accepted
// (they join without teams then; the members who joined keep theirs in memberships.teams).
const { idList, migration } = require('../config/migration.cjs');

// The expression of 0001-02 (TEAMS there, not exported): every team has 1 to 80 characters and is not blank.
const TEAMS = `'$[*] ? (!(@ like_regex "^.{1,80}$" flag "s") || !(@ like_regex "[^[:space:]]" flag "s"))'`;

module.exports = migration(__filename, {
  up: [
    `ALTER TABLE public.invites ADD COLUMN teams text[] NOT NULL DEFAULT '{}'
       CONSTRAINT invites_teams_check CHECK (${idList('teams', 20)} AND NOT jsonb_path_exists(to_jsonb(teams), ${TEAMS}));
     GRANT INSERT (teams) ON public.invites TO dozor_app;`,
  ],
  down: [
    `REVOKE INSERT (teams) ON public.invites FROM dozor_app;
     ALTER TABLE public.invites DROP COLUMN teams;`,
  ],
});
