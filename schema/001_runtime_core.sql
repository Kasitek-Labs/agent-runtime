-- kasitek-agent-runtime baseline schema (v0.1.0)
-- Template placeholder {{SCHEMA}} is validated and replaced by the migration runner.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE SCHEMA IF NOT EXISTS {{SCHEMA}};

CREATE OR REPLACE FUNCTION {{SCHEMA}}.reject_snapshot_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Immutable runtime snapshot or revision cannot be modified' USING ERRCODE = '23514';
END;
$$;

-- 1. Workspaces, Principals & Auth (API Keys + Applications + Ed25519 Delegations)
CREATE TABLE {{SCHEMA}}.organizations (
  id uuid PRIMARY KEY,
  slug text NOT NULL UNIQUE CHECK (length(slug) BETWEEN 1 AND 80),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  schedules_enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE {{SCHEMA}}.accounts (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE,
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 120),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE {{SCHEMA}}.memberships (
  organization_id uuid NOT NULL REFERENCES {{SCHEMA}}.organizations(id),
  account_id uuid NOT NULL REFERENCES {{SCHEMA}}.accounts(id),
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, account_id)
);

CREATE TABLE {{SCHEMA}}.api_keys (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES {{SCHEMA}}.organizations(id),
  account_id uuid NOT NULL REFERENCES {{SCHEMA}}.accounts(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  key_prefix text NOT NULL CHECK (length(key_prefix) BETWEEN 4 AND 24),
  secret_hash text NOT NULL UNIQUE CHECK (secret_hash ~ '^[a-f0-9]{64}$'),
  scopes text[] NOT NULL DEFAULT ARRAY[
    'agents:read','agents:manage','agents:publish',
    'connections:manage','runs:start','runs:read','runs:control','reviews:decide',
    'knowledge:manage','memory:manage'
  ]::text[],
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX api_keys_org_idx ON {{SCHEMA}}.api_keys(organization_id) WHERE revoked_at IS NULL;

CREATE TABLE {{SCHEMA}}.applications (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES {{SCHEMA}}.organizations(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  agent_ids uuid[] NOT NULL DEFAULT '{}',
  created_by uuid NOT NULL REFERENCES {{SCHEMA}}.accounts(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE (organization_id, id)
);

CREATE TABLE {{SCHEMA}}.application_credentials (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  application_id uuid NOT NULL,
  secret_hash text NOT NULL UNIQUE CHECK (secret_hash ~ '^[a-f0-9]{64}$'),
  scopes text[] NOT NULL CHECK (
    scopes <@ ARRAY[
      'agents:read','agents:manage','agents:publish','connections:manage',
      'runs:start','runs:read','runs:control','reviews:decide','knowledge:manage','memory:manage'
    ]::text[] AND cardinality(scopes) > 0
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  FOREIGN KEY (organization_id, application_id) REFERENCES {{SCHEMA}}.applications(organization_id, id)
);

CREATE TABLE {{SCHEMA}}.application_signing_keys (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  application_id uuid NOT NULL,
  public_key text NOT NULL CHECK (length(public_key) BETWEEN 32 AND 4096),
  algorithm text NOT NULL CHECK (algorithm = 'ed25519'),
  created_by uuid NOT NULL REFERENCES {{SCHEMA}}.accounts(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  FOREIGN KEY (organization_id, application_id) REFERENCES {{SCHEMA}}.applications(organization_id, id)
);
CREATE INDEX application_signing_keys_active ON {{SCHEMA}}.application_signing_keys(application_id) WHERE revoked_at IS NULL;

-- 2. Agents, Immutable Versions & Execution Grants
CREATE TABLE {{SCHEMA}}.agents (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES {{SCHEMA}}.organizations(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  purpose text NOT NULL DEFAULT '',
  draft jsonb NOT NULL CHECK (jsonb_typeof(draft) = 'object'),
  draft_revision integer NOT NULL DEFAULT 1 CHECK (draft_revision > 0),
  default_version_id uuid,
  created_by uuid NOT NULL REFERENCES {{SCHEMA}}.accounts(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);

CREATE TABLE {{SCHEMA}}.agent_versions (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  number integer NOT NULL CHECK (number > 0),
  draft_revision integer NOT NULL CHECK (draft_revision > 0),
  execution_kind text NOT NULL DEFAULT 'agent' CHECK (execution_kind IN ('agent', 'business', 'workspace')),
  configuration jsonb NOT NULL,
  composition_digest text NOT NULL CHECK (composition_digest ~ '^[a-f0-9]{64}$'),
  tool_bindings jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by uuid NOT NULL REFERENCES {{SCHEMA}}.accounts(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, agent_id) REFERENCES {{SCHEMA}}.agents(organization_id, id),
  UNIQUE (agent_id, number),
  UNIQUE (organization_id, agent_id, id),
  UNIQUE (organization_id, id)
);
CREATE TRIGGER immutable_agent_version BEFORE UPDATE OR DELETE ON {{SCHEMA}}.agent_versions
  FOR EACH ROW EXECUTE FUNCTION {{SCHEMA}}.reject_snapshot_update();

CREATE TABLE {{SCHEMA}}.execution_grants (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES {{SCHEMA}}.organizations(id),
  resource_id text NOT NULL,
  caller_client_id text NOT NULL,
  principal jsonb NOT NULL,
  application_credential_id uuid,
  version_id uuid NOT NULL,
  operations jsonb NOT NULL CHECK (jsonb_typeof(operations) = 'array'),
  source_revision_ids uuid[] NOT NULL DEFAULT '{}',
  connected_tool_binding_ids uuid[] NOT NULL DEFAULT '{}',
  max_input_bytes integer NOT NULL DEFAULT 65536 CHECK (max_input_bytes BETWEEN 1 AND 262144),
  max_output_tokens integer NOT NULL DEFAULT 8192 CHECK (max_output_tokens BETWEEN 1 AND 65536),
  max_context_tokens integer NOT NULL DEFAULT 32768 CHECK (max_context_tokens BETWEEN 2048 AND 1048576),
  root_token_limit integer NOT NULL DEFAULT 128000 CHECK (root_token_limit BETWEEN 2048 AND 2097152),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, version_id) REFERENCES {{SCHEMA}}.agent_versions(organization_id, id),
  UNIQUE (organization_id, id),
  CHECK (expires_at > created_at)
);

-- 3. Conversations, Runs/Tasks, Root Locks & Durable Event Stream
CREATE TABLE {{SCHEMA}}.conversations (
  id uuid PRIMARY KEY,
  next_sequence bigint NOT NULL DEFAULT 1,
  title text,
  deleted_at timestamptz,
  archived_at timestamptz,
  retention_hold boolean NOT NULL DEFAULT false,
  organization_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  principal jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, agent_id) REFERENCES {{SCHEMA}}.agents(organization_id, id),
  UNIQUE (organization_id, id)
);

CREATE TABLE {{SCHEMA}}.tasks (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES {{SCHEMA}}.organizations(id),
  agent_id uuid NOT NULL,
  resource_id text NOT NULL,
  caller_client_id text NOT NULL,
  principal jsonb NOT NULL,
  version_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  request_key text NOT NULL CHECK (length(request_key) BETWEEN 1 AND 128),
  request_digest text NOT NULL CHECK (request_digest ~ '^[a-f0-9]{64}$'),
  input text NOT NULL CHECK (octet_length(input) BETWEEN 1 AND 65536),
  state text NOT NULL DEFAULT 'accepted' CHECK (state IN (
    'accepted', 'running', 'waiting_children', 'waiting_authority', 'waiting_review',
    'reconciling', 'cancel_requested', 'completed', 'incomplete', 'refused', 'failed', 'cancelled', 'uncertain'
  )),
  execution_purpose text NOT NULL DEFAULT 'production' CHECK (execution_purpose IN ('production', 'preview', 'delegation', 'compaction', 'evaluation')),
  turn_sequence bigint NOT NULL DEFAULT 1,
  harness_release text NOT NULL DEFAULT 'shared-protocol-v1',
  root_task_id uuid NOT NULL REFERENCES {{SCHEMA}}.tasks(id),
  parent_task_id uuid REFERENCES {{SCHEMA}}.tasks(id),
  depth integer NOT NULL DEFAULT 0 CHECK (depth BETWEEN 0 AND 4),
  delegation_operation_id text,
  effective_configuration jsonb,
  execution_policy_version integer NOT NULL DEFAULT 2,
  allocation_released boolean NOT NULL DEFAULT false,
  pending_outcome jsonb,
  disposition text NOT NULL DEFAULT 'settled' CHECK (disposition IN ('settled', 'pending_children', 'pending_resources')),
  allocation_active_ms integer NOT NULL DEFAULT 900000 CHECK (allocation_active_ms BETWEEN 1000 AND 3600000),
  root_token_limit integer NOT NULL DEFAULT 128000 CHECK (root_token_limit BETWEEN 2048 AND 2097152),
  tokens_used integer NOT NULL DEFAULT 0 CHECK (tokens_used >= 0),
  tokens_reserved integer NOT NULL DEFAULT 0 CHECK (tokens_reserved >= 0),
  model_calls integer NOT NULL DEFAULT 0 CHECK (model_calls BETWEEN 0 AND 64),
  tool_calls integer NOT NULL DEFAULT 0 CHECK (tool_calls BETWEEN 0 AND 128),
  active_ms integer NOT NULL DEFAULT 0 CHECK (active_ms >= 0),
  active_reserved_ms integer NOT NULL DEFAULT 0 CHECK (active_reserved_ms >= 0),
  deadline_at timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  history_cutoff bigint,
  control_generation bigint NOT NULL DEFAULT 0,
  runtime_invocation_id text,
  output text,
  error_code text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, agent_id) REFERENCES {{SCHEMA}}.agents(organization_id, id),
  FOREIGN KEY (organization_id, version_id) REFERENCES {{SCHEMA}}.agent_versions(organization_id, id),
  FOREIGN KEY (organization_id, grant_id) REFERENCES {{SCHEMA}}.execution_grants(organization_id, id),
  FOREIGN KEY (organization_id, conversation_id) REFERENCES {{SCHEMA}}.conversations(organization_id, id),
  UNIQUE (organization_id, caller_client_id, resource_id, request_key),
  UNIQUE (organization_id, id)
);

CREATE OR REPLACE FUNCTION {{SCHEMA}}.task_lineage_default() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.root_task_id IS NULL THEN NEW.root_task_id = NEW.id; END IF;
  IF (NEW.parent_task_id IS NULL AND (NEW.root_task_id <> NEW.id OR NEW.depth <> 0)) OR
     (NEW.parent_task_id IS NOT NULL AND (NEW.root_task_id = NEW.id OR NEW.depth < 1)) THEN
    RAISE EXCEPTION 'Invalid task lineage';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER task_lineage BEFORE INSERT ON {{SCHEMA}}.tasks FOR EACH ROW EXECUTE FUNCTION {{SCHEMA}}.task_lineage_default();
CREATE INDEX tasks_root_idx ON {{SCHEMA}}.tasks(root_task_id, parent_task_id);
CREATE INDEX tasks_org_state_idx ON {{SCHEMA}}.tasks(organization_id, state, updated_at);
CREATE UNIQUE INDEX conversation_turn_order ON {{SCHEMA}}.tasks(conversation_id, turn_sequence);

CREATE TABLE {{SCHEMA}}.messages (
  id uuid PRIMARY KEY,
  conversation_id uuid NOT NULL REFERENCES {{SCHEMA}}.conversations(id),
  organization_id uuid NOT NULL REFERENCES {{SCHEMA}}.organizations(id),
  sequence bigint NOT NULL CHECK (sequence > 0),
  role text NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
  content text NOT NULL DEFAULT '',
  task_id uuid REFERENCES {{SCHEMA}}.tasks(id),
  tool_calls jsonb,
  tool_call_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, sequence)
);

CREATE TABLE {{SCHEMA}}.application_delegations (
  task_id uuid PRIMARY KEY REFERENCES {{SCHEMA}}.tasks(id),
  organization_id uuid NOT NULL,
  application_id uuid NOT NULL,
  credential_id uuid NOT NULL,
  subject text NOT NULL CHECK (length(subject) BETWEEN 1 AND 256),
  assertion_digest text NOT NULL CHECK (assertion_digest ~ '^[a-f0-9]{64}$'),
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, application_id) REFERENCES {{SCHEMA}}.applications(organization_id, id)
);

-- Execution root row holds per-run-tree lock & budgets (replaces org-wide FOR UPDATE locks!)
CREATE TABLE {{SCHEMA}}.execution_roots (
  root_task_id uuid PRIMARY KEY REFERENCES {{SCHEMA}}.tasks(id),
  organization_id uuid NOT NULL REFERENCES {{SCHEMA}}.organizations(id),
  tokens_used integer NOT NULL DEFAULT 0 CHECK (tokens_used >= 0),
  tokens_reserved integer NOT NULL DEFAULT 0 CHECK (tokens_reserved >= 0),
  child_reserved_tokens integer NOT NULL DEFAULT 0 CHECK (child_reserved_tokens >= 0),
  model_calls integer NOT NULL DEFAULT 0 CHECK (model_calls BETWEEN 0 AND 64),
  tool_calls integer NOT NULL DEFAULT 0 CHECK (tool_calls BETWEEN 0 AND 128),
  active_ms integer NOT NULL DEFAULT 0 CHECK (active_ms >= 0),
  active_reserved_ms integer NOT NULL DEFAULT 0 CHECK (active_reserved_ms >= 0),
  child_reserved_ms integer NOT NULL DEFAULT 0 CHECK (child_reserved_ms >= 0),
  settled_at timestamptz
);

CREATE TABLE {{SCHEMA}}.delegations (
  parent_task_id uuid NOT NULL REFERENCES {{SCHEMA}}.tasks(id),
  operation_id text NOT NULL,
  slot integer NOT NULL CHECK (slot BETWEEN 0 AND 8),
  child_task_id uuid NOT NULL UNIQUE REFERENCES {{SCHEMA}}.tasks(id),
  binding_id text NOT NULL,
  input_manifest jsonb NOT NULL CHECK (jsonb_typeof(input_manifest) = 'object'),
  request_digest text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (parent_task_id, operation_id, slot)
);
CREATE TRIGGER immutable_delegation BEFORE UPDATE OR DELETE ON {{SCHEMA}}.delegations
  FOR EACH ROW EXECUTE FUNCTION {{SCHEMA}}.reject_snapshot_update();

-- Event store + NOTIFY trigger for true push SSE & cursor replay
CREATE TABLE {{SCHEMA}}.task_events (
  sequence bigserial PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES {{SCHEMA}}.tasks(id),
  event_key text NOT NULL,
  kind text NOT NULL CHECK (length(kind) BETWEEN 1 AND 100),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (task_id, event_key)
);
CREATE INDEX task_events_task_seq_idx ON {{SCHEMA}}.task_events(task_id, sequence);

CREATE OR REPLACE FUNCTION {{SCHEMA}}.notify_task_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('runtime_task_event', NEW.task_id::text || ':' || NEW.sequence::text);
  RETURN NEW;
END;
$$;
CREATE TRIGGER task_event_notify AFTER INSERT ON {{SCHEMA}}.task_events
  FOR EACH ROW EXECUTE FUNCTION {{SCHEMA}}.notify_task_event();

-- Lightweight outbox + NOTIFY wakeup (falls back cleanly if worker reconnects)
CREATE TABLE {{SCHEMA}}.task_outbox (
  task_id uuid PRIMARY KEY REFERENCES {{SCHEMA}}.tasks(id),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  lease_owner uuid,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  dispatched_at timestamptz,
  last_error_code text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX task_outbox_due ON {{SCHEMA}}.task_outbox(available_at) WHERE dispatched_at IS NULL;

CREATE OR REPLACE FUNCTION {{SCHEMA}}.notify_task_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('runtime_task_outbox', NEW.task_id::text);
  RETURN NEW;
END;
$$;
CREATE TRIGGER task_outbox_notify AFTER INSERT ON {{SCHEMA}}.task_outbox
  FOR EACH ROW EXECUTE FUNCTION {{SCHEMA}}.notify_task_outbox();

CREATE TABLE {{SCHEMA}}.task_controls (
  task_id uuid NOT NULL REFERENCES {{SCHEMA}}.tasks(id),
  generation bigint NOT NULL,
  kind text NOT NULL DEFAULT 'authority' CHECK (kind IN ('authority', 'review', 'instruction', 'cancel')),
  dispatched_at timestamptz,
  PRIMARY KEY (task_id, generation)
);

CREATE TABLE {{SCHEMA}}.operations (
  id text PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES {{SCHEMA}}.tasks(id),
  kind text NOT NULL CHECK (kind IN ('model', 'compaction', 'tool', 'delegation', 'resource')),
  name text NOT NULL,
  request_digest text NOT NULL CHECK (request_digest ~ '^[a-f0-9]{64}$'),
  request jsonb NOT NULL,
  state text NOT NULL CHECK (state IN ('started', 'completed', 'failed', 'uncertain')),
  output jsonb,
  error_code text,
  reserved_tokens integer NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
  accounted_tokens integer NOT NULL DEFAULT 0 CHECK (accounted_tokens >= 0),
  reserved_ms integer NOT NULL CHECK (reserved_ms >= 0),
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  attempt_id uuid NOT NULL,
  adapter_version text NOT NULL DEFAULT '1',
  UNIQUE (task_id, id)
);
CREATE INDEX operation_task ON {{SCHEMA}}.operations(task_id, started_at, id);

CREATE TABLE {{SCHEMA}}.context_snapshots (
  id text PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES {{SCHEMA}}.tasks(id),
  step integer NOT NULL,
  digest text NOT NULL,
  payload jsonb NOT NULL,
  source_references jsonb NOT NULL DEFAULT '[]'::jsonb,
  memory_scope_id uuid,
  memory_generation bigint,
  history_cutoff bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (task_id, step)
);
CREATE TRIGGER immutable_context_snapshot BEFORE UPDATE ON {{SCHEMA}}.context_snapshots
  FOR EACH ROW EXECUTE FUNCTION {{SCHEMA}}.reject_snapshot_update();

CREATE TABLE {{SCHEMA}}.usage_accounts (
  organization_id uuid NOT NULL REFERENCES {{SCHEMA}}.organizations(id),
  day date NOT NULL,
  token_allowance integer NOT NULL DEFAULT 5000000 CHECK (token_allowance > 0),
  reserved_tokens integer NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
  consumed_tokens integer NOT NULL DEFAULT 0 CHECK (consumed_tokens >= 0),
  PRIMARY KEY (organization_id, day),
  CHECK (reserved_tokens + consumed_tokens <= token_allowance)
);

CREATE TABLE {{SCHEMA}}.usage_reservations (
  task_id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  day date NOT NULL,
  tokens integer NOT NULL CHECK (tokens > 0),
  settled_at timestamptz,
  FOREIGN KEY (organization_id, task_id) REFERENCES {{SCHEMA}}.tasks(organization_id, id),
  FOREIGN KEY (organization_id, day) REFERENCES {{SCHEMA}}.usage_accounts(organization_id, day)
);

CREATE TABLE {{SCHEMA}}.usage_ledger (
  task_id uuid PRIMARY KEY REFERENCES {{SCHEMA}}.tasks(id),
  operation_id text NOT NULL UNIQUE,
  accounted_tokens integer NOT NULL CHECK (accounted_tokens >= 0),
  input_tokens integer NOT NULL DEFAULT 0,
  output_tokens integer NOT NULL DEFAULT 0,
  outcome text NOT NULL CHECK (outcome IN ('completed', 'incomplete', 'refused', 'failed', 'cancelled', 'uncertain')),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 4. Model Providers, Encrypted Credentials, Grants & Continuations
CREATE TABLE {{SCHEMA}}.model_provider_connections (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES {{SCHEMA}}.organizations(id),
  created_by uuid NOT NULL REFERENCES {{SCHEMA}}.accounts(id),
  provider_id text NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  endpoint text NOT NULL,
  protocol text NOT NULL CHECK (protocol IN ('openai_chat_completions', 'openai_responses', 'anthropic_messages', 'google_generate_content')),
  definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  credential_revision integer NOT NULL DEFAULT 1 CHECK (credential_revision > 0),
  custody text NOT NULL DEFAULT 'user_supplied' CHECK (custody IN ('user_supplied', 'platform_managed')),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'revoked', 'removed')),
  verification text NOT NULL DEFAULT 'saved' CHECK (verification IN ('saved', 'discovered', 'inference_verified', 'tools_verified')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);

CREATE TABLE {{SCHEMA}}.model_provider_credentials (
  organization_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  endpoint text NOT NULL,
  protocol text NOT NULL,
  envelope jsonb,
  state text NOT NULL CHECK (state IN ('active', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, connection_id, revision),
  FOREIGN KEY (organization_id, connection_id) REFERENCES {{SCHEMA}}.model_provider_connections(organization_id, id)
);

CREATE TABLE {{SCHEMA}}.model_provider_use_grants (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  consumer jsonb NOT NULL CHECK (jsonb_typeof(consumer) = 'object'),
  roles jsonb NOT NULL CHECK (jsonb_typeof(roles) = 'array' AND jsonb_array_length(roles) > 0),
  model_ids jsonb NOT NULL CHECK (jsonb_typeof(model_ids) = 'array' AND jsonb_array_length(model_ids) > 0),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, connection_id) REFERENCES {{SCHEMA}}.model_provider_connections(organization_id, id),
  UNIQUE (organization_id, id)
);

CREATE TABLE {{SCHEMA}}.model_provider_defaults (
  organization_id uuid PRIMARY KEY REFERENCES {{SCHEMA}}.organizations(id),
  connection_id uuid NOT NULL,
  model_id text NOT NULL CHECK (length(model_id) BETWEEN 1 AND 256),
  use_grant_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  updated_by uuid NOT NULL REFERENCES {{SCHEMA}}.accounts(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, connection_id) REFERENCES {{SCHEMA}}.model_provider_connections(organization_id, id),
  FOREIGN KEY (organization_id, use_grant_id) REFERENCES {{SCHEMA}}.model_provider_use_grants(organization_id, id)
);

CREATE TABLE {{SCHEMA}}.task_model_routes (
  task_id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  routes jsonb NOT NULL CHECK (jsonb_typeof(routes) = 'object'),
  snapshot_digest text NOT NULL CHECK (snapshot_digest ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, task_id) REFERENCES {{SCHEMA}}.tasks(organization_id, id),
  UNIQUE (organization_id, task_id)
);
CREATE TRIGGER immutable_task_model_routes BEFORE UPDATE OR DELETE ON {{SCHEMA}}.task_model_routes
  FOR EACH ROW EXECUTE FUNCTION {{SCHEMA}}.reject_snapshot_update();

CREATE TABLE {{SCHEMA}}.private_model_continuations (
  operation_id text PRIMARY KEY,
  organization_id uuid NOT NULL,
  task_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('primary', 'compaction', 'delegated')),
  route_binding_digest text NOT NULL CHECK (route_binding_digest ~ '^[a-f0-9]{64}$'),
  request_digest text NOT NULL CHECK (request_digest ~ '^[a-f0-9]{64}$'),
  state text NOT NULL CHECK (state IN ('started', 'completed', 'rejected', 'uncertain')),
  assistant_digest text CHECK (assistant_digest ~ '^[a-f0-9]{64}$'),
  tool_call_ids text[] NOT NULL DEFAULT '{}',
  native_state jsonb,
  native_state_digest text CHECK (native_state_digest ~ '^[a-f0-9]{64}$'),
  response_guard jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  FOREIGN KEY (task_id, operation_id) REFERENCES {{SCHEMA}}.operations(task_id, id)
);

-- 5. Connected Tools, MCP OAuth, OpenAPI & Digest-Pinned Approvals
CREATE TABLE {{SCHEMA}}.connections (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES {{SCHEMA}}.organizations(id),
  kind text NOT NULL DEFAULT 'mcp' CHECK (kind IN ('mcp', 'openapi', 'http', 'provider')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  target_id text NOT NULL,
  endpoint text,
  profile_id text NOT NULL DEFAULT 'generic-v1',
  policy_revision integer NOT NULL DEFAULT 1 CHECK (policy_revision > 0),
  resource_handles jsonb NOT NULL DEFAULT '[]'::jsonb,
  selections jsonb NOT NULL DEFAULT '[]'::jsonb,
  credential_revision integer NOT NULL DEFAULT 1,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'revoked', 'removed')),
  created_by uuid NOT NULL REFERENCES {{SCHEMA}}.accounts(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);

CREATE TABLE {{SCHEMA}}.connection_credentials (
  connection_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  envelope jsonb,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, revision)
);

CREATE TABLE {{SCHEMA}}.capability_catalogs (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  account_id uuid NOT NULL REFERENCES {{SCHEMA}}.accounts(id),
  revision integer NOT NULL CHECK (revision > 0),
  credential_revision integer NOT NULL,
  policy_revision integer NOT NULL CHECK (policy_revision > 0),
  digest text NOT NULL CHECK (length(digest) = 64),
  catalog jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, connection_id) REFERENCES {{SCHEMA}}.connections(organization_id, id),
  UNIQUE (connection_id, revision),
  UNIQUE (organization_id, id)
);

CREATE TABLE {{SCHEMA}}.capability_bindings (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  catalog_id uuid NOT NULL,
  account_id uuid NOT NULL REFERENCES {{SCHEMA}}.accounts(id),
  alias text NOT NULL,
  digest text NOT NULL CHECK (length(digest) = 64),
  binding jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, connection_id) REFERENCES {{SCHEMA}}.connections(organization_id, id),
  FOREIGN KEY (organization_id, catalog_id) REFERENCES {{SCHEMA}}.capability_catalogs(organization_id, id),
  UNIQUE (organization_id, alias),
  UNIQUE (organization_id, id)
);

CREATE TABLE {{SCHEMA}}.tool_invocation_reviews (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  task_id uuid NOT NULL,
  root_task_id uuid NOT NULL,
  operation_id text NOT NULL,
  tool_name text NOT NULL,
  binding_id uuid,
  binding_digest text NOT NULL CHECK (length(binding_digest) = 64),
  request_digest text NOT NULL CHECK (length(request_digest) = 64),
  arguments jsonb NOT NULL,
  connection_id uuid,
  connection_policy_revision integer NOT NULL DEFAULT 1,
  reviewer_account_id uuid REFERENCES {{SCHEMA}}.accounts(id),
  state text NOT NULL CHECK (state IN ('pending', 'approved', 'rejected', 'claimed', 'completed', 'uncertain', 'invalidated', 'expired')),
  decision_note text,
  awakeable_id text,
  expires_at timestamptz NOT NULL,
  approved_at timestamptz,
  claimed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, task_id) REFERENCES {{SCHEMA}}.tasks(organization_id, id),
  FOREIGN KEY (organization_id, root_task_id) REFERENCES {{SCHEMA}}.tasks(organization_id, id),
  UNIQUE (task_id, operation_id)
);
CREATE INDEX tool_reviews_task_state_idx ON {{SCHEMA}}.tool_invocation_reviews(organization_id, task_id, state, created_at);

CREATE OR REPLACE FUNCTION {{SCHEMA}}.notify_tool_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('runtime_tool_review', NEW.task_id::text || ':' || NEW.id::text || ':' || NEW.state);
  RETURN NEW;
END;
$$;
CREATE TRIGGER tool_review_notify AFTER INSERT OR UPDATE OF state ON {{SCHEMA}}.tool_invocation_reviews
  FOR EACH ROW EXECUTE FUNCTION {{SCHEMA}}.notify_tool_review();

-- 6. Memory, Knowledge (Lexical + pgvector), Artifacts, Sandboxes & Context Continuity
CREATE TABLE {{SCHEMA}}.memory_scopes (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  account_id uuid NOT NULL REFERENCES {{SCHEMA}}.accounts(id),
  generation bigint NOT NULL DEFAULT 0,
  next_expiry_at timestamptz,
  UNIQUE (organization_id, agent_id, account_id),
  FOREIGN KEY (organization_id, agent_id) REFERENCES {{SCHEMA}}.agents(organization_id, id)
);

CREATE TABLE {{SCHEMA}}.memories (
  id uuid PRIMARY KEY,
  scope_id uuid NOT NULL REFERENCES {{SCHEMA}}.memory_scopes(id),
  kind text NOT NULL CHECK (kind IN ('semantic', 'episodic')),
  status text NOT NULL CHECK (status IN ('candidate', 'accepted', 'forgotten')),
  content text NOT NULL CHECK (octet_length(content) <= 8192),
  content_digest text NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  source_task_id uuid REFERENCES {{SCHEMA}}.tasks(id),
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'forgotten' OR content = '')
);
CREATE INDEX memory_search ON {{SCHEMA}}.memories USING gin(to_tsvector('simple', content));

CREATE TABLE {{SCHEMA}}.memory_revisions (
  memory_id uuid NOT NULL REFERENCES {{SCHEMA}}.memories(id),
  revision integer NOT NULL,
  content text NOT NULL,
  content_digest text NOT NULL,
  status text NOT NULL,
  content_purged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (memory_id, revision)
);

CREATE TABLE {{SCHEMA}}.sources (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES {{SCHEMA}}.organizations(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  kind text NOT NULL DEFAULT 'document',
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'withdrawn', 'deleted')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid NOT NULL REFERENCES {{SCHEMA}}.accounts(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);

CREATE TABLE {{SCHEMA}}.source_revisions (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  source_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  content_digest text NOT NULL CHECK (content_digest ~ '^[a-f0-9]{64}$'),
  state text NOT NULL DEFAULT 'ready' CHECK (state IN ('pending', 'ready', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, source_id) REFERENCES {{SCHEMA}}.sources(organization_id, id),
  UNIQUE (source_id, revision),
  UNIQUE (organization_id, id)
);

CREATE TABLE {{SCHEMA}}.source_chunks (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  source_id uuid NOT NULL,
  source_revision_id uuid NOT NULL REFERENCES {{SCHEMA}}.source_revisions(id),
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  section_title text,
  content text NOT NULL,
  content_digest text NOT NULL CHECK (content_digest ~ '^[a-f0-9]{64}$'),
  embedding vector(1536),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_revision_id, ordinal)
);
CREATE INDEX source_chunks_tsv_idx ON {{SCHEMA}}.source_chunks USING gin(to_tsvector('simple', content));

CREATE TABLE {{SCHEMA}}.artifacts (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  account_id uuid NOT NULL REFERENCES {{SCHEMA}}.accounts(id),
  task_id uuid REFERENCES {{SCHEMA}}.tasks(id),
  operation_id text NOT NULL,
  request_digest text NOT NULL,
  object_key text NOT NULL UNIQUE,
  content_type text NOT NULL,
  bytes integer NOT NULL CHECK (bytes BETWEEN 0 AND 10485760),
  content_digest text NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'available', 'deleted')),
  content_bytes bytea,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, agent_id) REFERENCES {{SCHEMA}}.agents(organization_id, id)
);

CREATE TABLE {{SCHEMA}}.sandbox_allocations (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES {{SCHEMA}}.organizations(id),
  root_task_id uuid NOT NULL,
  task_id uuid NOT NULL,
  operation_id text NOT NULL,
  request_digest text NOT NULL,
  driver_id text NOT NULL DEFAULT 'local-container',
  state text NOT NULL CHECK (state IN ('provisioning', 'running', 'completed', 'destroying', 'destroyed', 'uncertain')),
  lease_expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, root_task_id) REFERENCES {{SCHEMA}}.tasks(organization_id, id),
  FOREIGN KEY (organization_id, task_id) REFERENCES {{SCHEMA}}.tasks(organization_id, id),
  UNIQUE (task_id, operation_id)
);

CREATE TABLE {{SCHEMA}}.context_continuity_checkpoints (
  id text PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES {{SCHEMA}}.organizations(id),
  conversation_id uuid NOT NULL REFERENCES {{SCHEMA}}.conversations(id),
  task_id uuid NOT NULL REFERENCES {{SCHEMA}}.tasks(id),
  revision bigint NOT NULL CHECK (revision > 0),
  summary text NOT NULL,
  summary_digest text NOT NULL CHECK (summary_digest ~ '^[a-f0-9]{64}$'),
  covered_history_ids uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, revision)
);

CREATE TABLE {{SCHEMA}}.schema_version (
  version text PRIMARY KEY,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);
