package provider

// A stand-in of the Dozor API for the tests: the token-callable service and check endpoints, in memory, with the strictness of the
// zod contracts that matters to the provider (unknown keys refused, a heartbeat refuses the probe fields, defaults filled in on
// create, managed_by kept exactly as sent). It records every request.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

const fakeToken = "dz_ci_fake0123456789abcdefghijklmnopqrstuvwxyzABCDEFG"

type apiRequest struct {
	Method, Path string
	Body         map[string]any
	List         []any
}

type fakeAPI struct {
	t      *testing.T
	server *httptest.Server
	mu     sync.Mutex
	next   int
	// services and checks by id, as the API would answer them.
	services map[string]map[string]any
	checks   map[string]map[string]any
	requests []apiRequest
	// failNext makes the next request of this method+path prefix answer this error once.
	failNext map[string]apiError
	// dropMark makes the next created service lose managed_by.
	dropMark bool
}

type apiError struct {
	status      int
	code, field string
}

func newFakeAPI(t *testing.T) *fakeAPI {
	api := &fakeAPI{t: t, services: map[string]map[string]any{}, checks: map[string]map[string]any{}, failNext: map[string]apiError{}}
	api.server = httptest.NewServer(http.HandlerFunc(api.serve))
	t.Cleanup(api.server.Close)
	return api
}

func (a *fakeAPI) id() string {
	a.next++
	return fmt.Sprintf("0190a5b0-0000-7000-8000-%012x", a.next)
}

// writes are the requests that change something (not GET).
func (a *fakeAPI) writes() []apiRequest {
	a.mu.Lock()
	defer a.mu.Unlock()
	var out []apiRequest
	for _, r := range a.requests {
		if r.Method != http.MethodGet {
			out = append(out, r)
		}
	}
	return out
}

func (a *fakeAPI) clearRequests() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.requests = nil
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, code, message, field string) {
	e := map[string]any{"code": code, "message": message}
	if field != "" {
		e["field"] = field
	}
	writeJSON(w, status, map[string]any{"error": e})
}

func (a *fakeAPI) serve(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if r.Header.Get("Authorization") != "Bearer "+fakeToken {
		writeError(w, 401, "unauthenticated", "no valid credentials", "")
		return
	}
	raw, _ := io.ReadAll(r.Body)
	req := apiRequest{Method: r.Method, Path: r.URL.Path}
	if len(raw) > 0 {
		dec := json.NewDecoder(bytes.NewReader(raw))
		var v any
		if err := dec.Decode(&v); err != nil {
			writeError(w, 400, "validation_failed", "not JSON", "body")
			return
		}
		switch x := v.(type) {
		case map[string]any:
			req.Body = x
		case []any:
			req.List = x
		}
	}
	a.requests = append(a.requests, req)
	for prefix, e := range a.failNext {
		if strings.HasPrefix(r.Method+" "+r.URL.Path, prefix) {
			delete(a.failNext, prefix)
			writeError(w, e.status, e.code, "refused by the test", e.field)
			return
		}
	}
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/api/v1/"), "/")
	switch {
	case r.Method == "POST" && len(parts) == 1 && parts[0] == "services":
		a.createService(w, req.Body)
	case len(parts) == 2 && parts[0] == "services":
		a.service(w, r.Method, parts[1], req.Body)
	case r.Method == "PUT" && len(parts) == 4 && parts[0] == "services" && parts[2] == "envs":
		a.setEnv(w, parts[1], parts[3], req.Body)
	case r.Method == "PUT" && len(parts) == 3 && parts[0] == "services" && parts[2] == "deps":
		a.setDeps(w, parts[1], req.List)
	case r.Method == "POST" && len(parts) == 3 && parts[0] == "services" && parts[2] == "checks":
		a.createCheck(w, parts[1], req.Body)
	case len(parts) == 2 && parts[0] == "checks":
		a.check(w, r.Method, parts[1], req.Body)
	default:
		writeError(w, 404, "not_found", "no such route", "")
	}
}

// strict refuses keys outside `allowed` like a zod strictObject.
func strict(w http.ResponseWriter, body map[string]any, allowed ...string) bool {
	ok := map[string]bool{}
	for _, k := range allowed {
		ok[k] = true
	}
	for k := range body {
		if !ok[k] {
			writeError(w, 400, "validation_failed", "unknown key", "body."+k)
			return false
		}
	}
	return true
}

func (a *fakeAPI) createService(w http.ResponseWriter, body map[string]any) {
	if !strict(w, body, "name", "type", "owner_team", "managed_by", "envs") {
		return
	}
	for _, s := range a.services {
		if s["name"] == body["name"] {
			writeError(w, 409, "conflict", "a service with this name exists", "body.name")
			return
		}
	}
	envs := []any{}
	if list, ok := body["envs"].([]any); ok {
		envs = list
	}
	s := map[string]any{
		"id": a.id(), "name": body["name"], "type": body["type"], "owner_team": body["owner_team"], "managed_by": body["managed_by"],
		"envs": envs, "deps": []any{}, "created_at": "2026-12-20T12:00:00.000Z",
	}
	if a.dropMark {
		s["managed_by"] = nil
		a.dropMark = false
	}
	a.services[s["id"].(string)] = s
	writeJSON(w, 201, s)
}

func (a *fakeAPI) service(w http.ResponseWriter, method, id string, body map[string]any) {
	s, ok := a.services[id]
	if !ok {
		writeError(w, 404, "not_found", "no such service", "")
		return
	}
	switch method {
	case "GET":
		writeJSON(w, 200, s)
	case "PATCH":
		if !strict(w, body, "name", "owner_team", "managed_by") {
			return
		}
		for k, v := range body {
			s[k] = v
		}
		writeJSON(w, 200, s)
	case "DELETE":
		delete(a.services, id)
		for cid, c := range a.checks {
			if c["service_id"] == id {
				delete(a.checks, cid)
			}
		}
		w.WriteHeader(204)
	default:
		writeError(w, 404, "not_found", "no such route", "")
	}
}

func (a *fakeAPI) setEnv(w http.ResponseWriter, id, env string, body map[string]any) {
	s, ok := a.services[id]
	if !ok {
		writeError(w, 404, "not_found", "no such service", "")
		return
	}
	if !strict(w, body, "base_url", "enabled") {
		return
	}
	row := map[string]any{"env_id": env, "base_url": body["base_url"], "enabled": body["enabled"]}
	envs := s["envs"].([]any)
	for i, e := range envs {
		if e.(map[string]any)["env_id"] == env {
			envs[i] = row
			writeJSON(w, 200, row)
			return
		}
	}
	s["envs"] = append(envs, row)
	writeJSON(w, 200, row)
}

func (a *fakeAPI) setDeps(w http.ResponseWriter, id string, list []any) {
	s, ok := a.services[id]
	if !ok {
		writeError(w, 404, "not_found", "no such service", "")
		return
	}
	old := map[string]map[string]any{}
	for _, d := range s["deps"].([]any) {
		old[d.(map[string]any)["depends_on_id"].(string)] = d.(map[string]any)
	}
	next := []any{}
	for _, item := range list {
		e := item.(map[string]any)
		if !strict(w, e, "depends_on_id", "confirmed") {
			return
		}
		to := e["depends_on_id"].(string)
		if _, ok := a.services[to]; !ok {
			writeError(w, 400, "validation_failed", "not a service of this company", "body.0.depends_on_id")
			return
		}
		if prev, ok := old[to]; ok && prev["source"] == "traffic" {
			next = append(next, prev)
			continue
		}
		next = append(next, map[string]any{"depends_on_id": to, "source": "manual", "confirmed": true})
	}
	s["deps"] = next
	writeJSON(w, 200, next)
}

var probeFields = []string{"interval_s", "timeout_ms", "run_from", "flap_n", "flap_m", "min_locations"}

func (a *fakeAPI) createCheck(w http.ResponseWriter, serviceID string, body map[string]any) {
	if _, ok := a.services[serviceID]; !ok {
		writeError(w, 404, "not_found", "no such service", "")
		return
	}
	kind, _ := body["kind"].(string)
	allowed := []string{"kind", "config", "severity", "env_ids"}
	if kind != "heartbeat" {
		allowed = append(allowed, probeFields...)
	}
	if !strict(w, body, allowed...) {
		return
	}
	c := map[string]any{
		"id": a.id(), "service_id": serviceID, "kind": kind, "config": withDefaults(kind, body["config"].(map[string]any)),
		"severity": "critical", "env_ids": nil, "created_at": "2026-12-20T12:00:00.000Z", "updated_at": "2026-12-20T12:00:00.000Z",
	}
	if kind != "heartbeat" {
		if body["run_from"] == nil {
			writeError(w, 400, "validation_failed", "required", "body.run_from")
			return
		}
		for k, v := range map[string]any{"interval_s": 30, "timeout_ms": 5000, "flap_n": 2, "flap_m": 3, "min_locations": 1} {
			c[k] = v
		}
	}
	for k, v := range body {
		if k != "config" {
			c[k] = v
		}
	}
	a.checks[c["id"].(string)] = c
	writeJSON(w, 201, c)
}

// withDefaults fills in the defaults of the kinds the tests use (ssl: port 443, warn_days 14, crit_days 3), like `req` mode.
func withDefaults(kind string, cfg map[string]any) map[string]any {
	out := map[string]any{}
	for k, v := range cfg {
		out[k] = v
	}
	if kind == "ssl" {
		for k, v := range map[string]any{"port": 443, "warn_days": 14, "crit_days": 3} {
			if _, ok := out[k]; !ok {
				out[k] = v
			}
		}
	}
	return out
}

func (a *fakeAPI) check(w http.ResponseWriter, method, id string, body map[string]any) {
	c, ok := a.checks[id]
	if !ok {
		writeError(w, 404, "not_found", "no such check", "")
		return
	}
	switch method {
	case "GET":
		writeJSON(w, 200, c)
	case "PATCH":
		allowed := []string{"kind", "config", "severity", "env_ids"}
		if c["kind"] != "heartbeat" {
			allowed = append(allowed, probeFields...)
		}
		if !strict(w, body, allowed...) {
			return
		}
		if body["kind"] != c["kind"] {
			writeError(w, 400, "validation_failed", "the kind cannot change", "body.kind")
			return
		}
		for k, v := range body {
			if k == "config" {
				v = withDefaults(c["kind"].(string), v.(map[string]any))
			}
			c[k] = v
		}
		c["updated_at"] = "2026-12-20T13:00:00.000Z"
		writeJSON(w, 200, c)
	case "DELETE":
		delete(a.checks, id)
		w.WriteHeader(204)
	default:
		writeError(w, 404, "not_found", "no such route", "")
	}
}
