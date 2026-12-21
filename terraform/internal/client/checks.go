package client

import (
	"context"
	"encoding/json"
)

// KindHeartbeat is the check kind that has no probe locations, interval, timeout or flapping window (a cron job pings it).
const KindHeartbeat = "heartbeat"

// Check as the API answers it (`Check`, a union by `kind`). The fields a heartbeat does not have are nil for it. `Config` is kept as
// raw JSON: it is a different object per kind and the server is its only judge.
type Check struct {
	ID           string          `json:"id"`
	ServiceID    string          `json:"service_id"`
	Kind         string          `json:"kind"`
	Config       json.RawMessage `json:"config"`
	IntervalS    *int64          `json:"interval_s,omitempty"`
	TimeoutMs    *int64          `json:"timeout_ms,omitempty"`
	Severity     string          `json:"severity"`
	RunFrom      []string        `json:"run_from,omitempty"`
	EnvIDs       []string        `json:"env_ids"`
	FlapN        *int64          `json:"flap_n,omitempty"`
	FlapM        *int64          `json:"flap_m,omitempty"`
	MinLocations *int64          `json:"min_locations,omitempty"`
	CreatedAt    string          `json:"created_at"`
	UpdatedAt    string          `json:"updated_at"`
}

// CheckRequest is the body of checks.create and checks.update (`CreateCheckRequest` / `UpdateCheckRequest`, strict objects). A nil
// field is not sent: on create the server applies the default of DATA_MODEL, on update the stored value stays. `EnvIDs` is always
// sent: null means every environment of the service. A heartbeat must leave the probe fields nil (the server refuses them).
type CheckRequest struct {
	Kind         string          `json:"kind"`
	Config       json.RawMessage `json:"config,omitempty"`
	IntervalS    *int64          `json:"interval_s,omitempty"`
	TimeoutMs    *int64          `json:"timeout_ms,omitempty"`
	Severity     *string         `json:"severity,omitempty"`
	RunFrom      []string        `json:"run_from,omitempty"`
	EnvIDs       []string        `json:"env_ids"`
	FlapN        *int64          `json:"flap_n,omitempty"`
	FlapM        *int64          `json:"flap_m,omitempty"`
	MinLocations *int64          `json:"min_locations,omitempty"`
}

// CreateCheck: POST /services/{id}/checks (checks.create, scope checks:write).
func (c *Client) CreateCheck(ctx context.Context, serviceID string, body CheckRequest) (*Check, error) {
	var out Check
	if err := c.call(ctx, OpChecksCreate, body, &out, serviceID); err != nil {
		return nil, err
	}
	return &out, nil
}

// GetCheck: GET /checks/{id} (checks.get).
func (c *Client) GetCheck(ctx context.Context, id string) (*Check, error) {
	var out Check
	if err := c.call(ctx, OpChecksGet, nil, &out, id); err != nil {
		return nil, err
	}
	return &out, nil
}

// UpdateCheck: PATCH /checks/{id} (checks.update). `Kind` must be the stored kind; a sent `Config` replaces the whole config.
func (c *Client) UpdateCheck(ctx context.Context, id string, body CheckRequest) (*Check, error) {
	var out Check
	if err := c.call(ctx, OpChecksUpdate, body, &out, id); err != nil {
		return nil, err
	}
	return &out, nil
}

// DeleteCheck: DELETE /checks/{id} (checks.delete). A check that is gone already is no error.
func (c *Client) DeleteCheck(ctx context.Context, id string) error {
	err := c.call(ctx, OpChecksDelete, nil, nil, id)
	if IsNotFound(err) {
		return nil
	}
	return err
}
