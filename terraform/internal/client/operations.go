package client

import (
	"context"
	"fmt"
	"strings"
)

// Operation is one endpoint of the public OpenAPI document: its operationId, method and path under /api/v1. Every call of the
// client goes through one of these, and the contract test (contract_test.go, build tag `contract`) checks each against the
// document the API serves.
type Operation struct {
	ID     string
	Method string
	Path   string
}

var (
	OpServicesCreate = Operation{"services.create", "POST", "/services"}
	OpServicesGet    = Operation{"services.get", "GET", "/services/{id}"}
	OpServicesUpdate = Operation{"services.update", "PATCH", "/services/{id}"}
	OpServicesDelete = Operation{"services.delete", "DELETE", "/services/{id}"}
	OpServicesSetEnv = Operation{"services.setEnv", "PUT", "/services/{id}/envs/{env}"}
	OpServicesDeps   = Operation{"services.setDeps", "PUT", "/services/{id}/deps"}
	OpChecksCreate   = Operation{"checks.create", "POST", "/services/{id}/checks"}
	OpChecksGet      = Operation{"checks.get", "GET", "/checks/{id}"}
	OpChecksUpdate   = Operation{"checks.update", "PATCH", "/checks/{id}"}
	OpChecksDelete   = Operation{"checks.delete", "DELETE", "/checks/{id}"}
)

// Operations is every operation the provider calls.
var Operations = []Operation{
	OpServicesCreate, OpServicesGet, OpServicesUpdate, OpServicesDelete, OpServicesSetEnv, OpServicesDeps,
	OpChecksCreate, OpChecksGet, OpChecksUpdate, OpChecksDelete,
}

// fill puts the escaped parameters into the placeholders of the path, in order. A count that does not match is a bug.
func (o Operation) fill(params ...string) (string, error) {
	out := o.Path
	for _, p := range params {
		start := strings.Index(out, "{")
		end := strings.Index(out, "}")
		if start < 0 || end < start {
			return "", fmt.Errorf("%s: too many path parameters", o.ID)
		}
		out = out[:start] + PathEscape(p) + out[end+1:]
	}
	if strings.Contains(out, "{") {
		return "", fmt.Errorf("%s: a path parameter is missing", o.ID)
	}
	return out, nil
}

// call sends one operation.
func (c *Client) call(ctx context.Context, op Operation, body, out any, params ...string) error {
	path, err := op.fill(params...)
	if err != nil {
		return err
	}
	return c.Do(ctx, op.Method, path, body, out)
}
