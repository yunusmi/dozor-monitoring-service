package client

import (
	"context"
)

// ManagedByTerraform is the value of `managed_by` the provider sets on every service it owns (contract `ManagedBy` of
// @dozor/contracts/services; the panel shows such a service as "managed by Terraform").
const ManagedByTerraform = "terraform"

// ServiceEnv is the address and switch of a service in one environment (`ServiceEnv`).
type ServiceEnv struct {
	EnvID   string  `json:"env_id"`
	BaseURL *string `json:"base_url"`
	Enabled bool    `json:"enabled"`
}

// ServiceDep is one dependency edge (`ServiceDep`). Source is `manual` or `traffic` (found by traffic, Q-39).
type ServiceDep struct {
	DependsOnID string `json:"depends_on_id"`
	Source      string `json:"source"`
	Confirmed   bool   `json:"confirmed"`
}

// Service as the API answers it (`Service`).
type Service struct {
	ID        string       `json:"id"`
	Name      string       `json:"name"`
	Type      string       `json:"type"`
	OwnerTeam *string      `json:"owner_team"`
	ManagedBy *string      `json:"managed_by"`
	Envs      []ServiceEnv `json:"envs"`
	Deps      []ServiceDep `json:"deps"`
	CreatedAt string       `json:"created_at"`
}

// ServiceEnvInput is one environment of a new service (`ServiceEnvInput`).
type ServiceEnvInput struct {
	EnvID   string  `json:"env_id"`
	BaseURL *string `json:"base_url"`
	Enabled bool    `json:"enabled"`
}

// CreateServiceRequest is the body of services.create (`CreateServiceRequest`, a strict object).
type CreateServiceRequest struct {
	Name      string            `json:"name"`
	Type      string            `json:"type"`
	OwnerTeam *string           `json:"owner_team"`
	ManagedBy string            `json:"managed_by"`
	Envs      []ServiceEnvInput `json:"envs"`
}

// UpdateServiceRequest is the body of services.update (`UpdateServiceRequest`). Every field is sent: the provider owns them all.
type UpdateServiceRequest struct {
	Name      string  `json:"name"`
	OwnerTeam *string `json:"owner_team"`
	ManagedBy string  `json:"managed_by"`
}

// SetServiceEnvRequest is the body of services.setEnv.
type SetServiceEnvRequest struct {
	BaseURL *string `json:"base_url"`
	Enabled bool    `json:"enabled"`
}

// SetDep is one entry of the body of services.setDeps; Confirmed nil keeps what the server has (a traffic edge stays as it is).
type SetDep struct {
	DependsOnID string `json:"depends_on_id"`
	Confirmed   *bool  `json:"confirmed,omitempty"`
}

// CreateService: POST /services (services.create, scope services:write).
func (c *Client) CreateService(ctx context.Context, body CreateServiceRequest) (*Service, error) {
	var out Service
	if err := c.call(ctx, OpServicesCreate, body, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// GetService: GET /services/{id} (services.get).
func (c *Client) GetService(ctx context.Context, id string) (*Service, error) {
	var out Service
	if err := c.call(ctx, OpServicesGet, nil, &out, id); err != nil {
		return nil, err
	}
	return &out, nil
}

// UpdateService: PATCH /services/{id} (services.update).
func (c *Client) UpdateService(ctx context.Context, id string, body UpdateServiceRequest) (*Service, error) {
	var out Service
	if err := c.call(ctx, OpServicesUpdate, body, &out, id); err != nil {
		return nil, err
	}
	return &out, nil
}

// DeleteService: DELETE /services/{id} (services.delete). A service that is gone already is no error.
func (c *Client) DeleteService(ctx context.Context, id string) error {
	err := c.call(ctx, OpServicesDelete, nil, nil, id)
	if IsNotFound(err) {
		return nil
	}
	return err
}

// SetServiceEnv: PUT /services/{id}/envs/{env} (services.setEnv).
func (c *Client) SetServiceEnv(ctx context.Context, id, envID string, body SetServiceEnvRequest) (*ServiceEnv, error) {
	var out ServiceEnv
	if err := c.call(ctx, OpServicesSetEnv, body, &out, id, envID); err != nil {
		return nil, err
	}
	return &out, nil
}

// SetServiceDeps: PUT /services/{id}/deps (services.setDeps); the list REPLACES the dependencies of the service.
func (c *Client) SetServiceDeps(ctx context.Context, id string, deps []SetDep) ([]ServiceDep, error) {
	if deps == nil {
		deps = []SetDep{}
	}
	var out []ServiceDep
	if err := c.call(ctx, OpServicesDeps, deps, &out, id); err != nil {
		return nil, err
	}
	return out, nil
}
