#!/bin/sh
# One-shot job `rabbitmq-init` (compose.yml): the application users of the vhost `dozor` and their permissions. Idempotent; it runs at
# every `up` and also applies changed passwords. It talks to the node with rabbitmqctl over Erlang distribution (the cookie of the
# shared data volume), never over AMQP.
# Passwords never appear on a command line or in this container: the broker container holds DOZOR_RABBITMQ_*_PASSWORD in its
# environment, and the Erlang code below reads them there (os:getenv runs on the node). rabbitmqctl add_user/change_password would
# need the password as an argument (reading it from stdin hangs without a terminal).
#
# Permissions (configure, write, read are regular expressions over exchange and queue names of the vhost):
#   dozor_api     its own objects only: the realtime exchange (it relays its own events between API processes, T-188), the agent
#                 command exchange (run-now relay, T-253), its server-named queues (amq.gen-*) and the default exchange
#                 (agent results to dozor.agent.results, T-215, and the replies of the command relay).
#                 NOTE: the T-122 wording "only the worker writes to dozor.realtime" predates T-188; write is needed since then.
#                 Write on the default exchange lets it publish to any queue by name: the code needs it (handoff.ts, command-relay.ts).
#   dozor_worker  everything named dozor.* (it declares the run, retry, dead-letter, notifier and agent-result topology), its
#                 server-named queues and the default exchange.
#   dozor_admin   the administrator from RABBITMQ_DEFAULT_USER (management, maintenance); never used by the apps.
set -eu
node=rabbit@rabbitmq
vhost=dozor
ctl() {
  rabbitmqctl -q -n "$node" "$@"
}
ctl await_startup --timeout 120

if ! ctl list_vhosts --no-table-headers name | grep -qx "$vhost"; then
  ctl add_vhost "$vhost"
fi

# user <name> <variable on the broker> <configure> <write> <read>
user() {
  result=$(ctl eval "
    case os:getenv(\"$2\") of
      false -> unset;
      \"\" -> unset;
      Value ->
        Password = unicode:characters_to_binary(Value),
        case rabbit_auth_backend_internal:lookup_user(<<\"$1\">>) of
          {error, not_found} ->
            ok = rabbit_auth_backend_internal:add_user(<<\"$1\">>, Password, <<\"rabbitmq-init\">>),
            created;
          {ok, _} ->
            ok = rabbit_auth_backend_internal:change_password(<<\"$1\">>, Password, <<\"rabbitmq-init\">>),
            updated
        end
    end.")
  case "$result" in
    created | updated) ;;
    unset)
      echo "rabbitmq-init: $2 is not set in the rabbitmq service" >&2
      exit 1
      ;;
    *)
      echo "rabbitmq-init: $1 could not be set up" >&2
      exit 1
      ;;
  esac
  ctl set_user_tags "$1"
  ctl set_permissions -p "$vhost" "$1" "$3" "$4" "$5"
  echo "rabbitmq-init: $1 $result"
}

API_OWN='^(dozor\.realtime|dozor\.agent\.commands|amq\.gen-.*)$'
user dozor_api DOZOR_RABBITMQ_API_PASSWORD "$API_OWN" '^(dozor\.realtime|dozor\.agent\.commands|amq\.gen-.*|amq\.default)$' "$API_OWN"
WORKER_ALL='^(dozor\..*|amq\.gen-.*|amq\.default)$'
user dozor_worker DOZOR_RABBITMQ_WORKER_PASSWORD "$WORKER_ALL" "$WORKER_ALL" "$WORKER_ALL"
