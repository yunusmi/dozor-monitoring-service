package client

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

const testToken = "dz_ci_0123456789abcdefghijABCDEFGHIJ0123456789abcdefg"

type seen struct {
	method, path, auth, agent, contentType, key, accept string
	body                                                string
}

// recorder answers with the given handlers in turn (the last one repeats) and records every request.
type recorder struct {
	mu       sync.Mutex
	requests []seen
	answers  []func(w http.ResponseWriter)
}

func (r *recorder) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	body, _ := io.ReadAll(req.Body)
	r.mu.Lock()
	r.requests = append(r.requests, seen{
		method: req.Method, path: req.URL.EscapedPath(), auth: req.Header.Get("Authorization"), agent: req.Header.Get("User-Agent"),
		contentType: req.Header.Get("Content-Type"), key: req.Header.Get("Idempotency-Key"), accept: req.Header.Get("Accept"), body: string(body),
	})
	i := len(r.requests) - 1
	if i >= len(r.answers) {
		i = len(r.answers) - 1
	}
	answer := r.answers[i]
	r.mu.Unlock()
	answer(w)
}

func jsonAnswer(status int, body string) func(w http.ResponseWriter) {
	return func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}
}

func newTestClient(t *testing.T, rec *recorder, waits *[]time.Duration) *Client {
	t.Helper()
	srv := httptest.NewServer(rec)
	t.Cleanup(srv.Close)
	c, err := New(Config{
		Endpoint:   srv.URL,
		Token:      testToken,
		UserAgent:  "terraform-provider-dozor/test",
		HTTPClient: srv.Client(),
		Sleep: func(_ context.Context, d time.Duration) error {
			if waits != nil {
				*waits = append(*waits, d)
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return c
}

const serviceJSON = `{"id":"0190a5b0-0000-7000-8000-000000000001","name":"gateway","type":"http","owner_team":null,"managed_by":"terraform","envs":[],"deps":[],"created_at":"2026-12-20T12:00:00.000Z"}`

func TestRequestsCarryTheTokenTheAgentAndJSON(t *testing.T) {
	rec := &recorder{answers: []func(http.ResponseWriter){jsonAnswer(201, serviceJSON)}}
	c := newTestClient(t, rec, nil)
	s, err := c.CreateService(context.Background(), CreateServiceRequest{Name: "gateway", Type: "http", ManagedBy: ManagedByTerraform, Envs: []ServiceEnvInput{}})
	if err != nil {
		t.Fatal(err)
	}
	if s.ID != "0190a5b0-0000-7000-8000-000000000001" || s.ManagedBy == nil || *s.ManagedBy != "terraform" {
		t.Fatalf("decoded %+v", s)
	}
	r := rec.requests[0]
	if r.method != "POST" || r.path != "/api/v1/services" {
		t.Fatalf("%s %s", r.method, r.path)
	}
	if r.auth != "Bearer "+testToken || r.agent != "terraform-provider-dozor/test" || r.contentType != "application/json" || r.accept != "application/json" {
		t.Fatalf("headers %+v", r)
	}
	if !strings.HasPrefix(r.key, "tf-") || len(r.key) != 3+32 {
		t.Fatalf("idempotency key %q", r.key)
	}
	var body map[string]any
	if err := json.Unmarshal([]byte(r.body), &body); err != nil {
		t.Fatal(err)
	}
	// owner_team is sent as null (the strict contract accepts it), managed_by always.
	if v, ok := body["owner_team"]; !ok || v != nil || body["managed_by"] != "terraform" || len(body) != 5 {
		t.Fatalf("body %s", r.body)
	}
}

func TestOnlyAPostCarriesAnIdempotencyKeyAndAGetNoBody(t *testing.T) {
	rec := &recorder{answers: []func(http.ResponseWriter){jsonAnswer(200, serviceJSON)}}
	c := newTestClient(t, rec, nil)
	if _, err := c.GetService(context.Background(), "0190a5b0-0000-7000-8000-000000000001"); err != nil {
		t.Fatal(err)
	}
	if _, err := c.UpdateService(context.Background(), "0190a5b0-0000-7000-8000-000000000001", UpdateServiceRequest{Name: "x", ManagedBy: "terraform"}); err != nil {
		t.Fatal(err)
	}
	if rec.requests[0].key != "" || rec.requests[0].body != "" || rec.requests[0].contentType != "" {
		t.Fatalf("GET %+v", rec.requests[0])
	}
	if rec.requests[1].method != "PATCH" || rec.requests[1].key != "" {
		t.Fatalf("PATCH %+v", rec.requests[1])
	}
}

func TestAPathSegmentIsEscaped(t *testing.T) {
	rec := &recorder{answers: []func(http.ResponseWriter){jsonAnswer(404, `{"error":{"code":"not_found","message":"no such service"}}`)}}
	c := newTestClient(t, rec, nil)
	_, err := c.GetService(context.Background(), "../orgs?x=1#y")
	if !IsNotFound(err) {
		t.Fatalf("err %v", err)
	}
	if got := rec.requests[0].path; got != "/api/v1/services/..%2Forgs%3Fx=1%23y" {
		t.Fatalf("path %q", got)
	}
}

func TestAnErrorAnswerBecomesAnAPIErrorWithoutTheToken(t *testing.T) {
	rec := &recorder{answers: []func(http.ResponseWriter){jsonAnswer(409, `{"error":{"code":"conflict","message":"a service with this name exists","field":"body.name"}}`)}}
	c := newTestClient(t, rec, nil)
	_, err := c.CreateService(context.Background(), CreateServiceRequest{Name: "gateway", Type: "http", ManagedBy: "terraform"})
	var apiErr *APIError
	if !errors.As(err, &apiErr) {
		t.Fatalf("err %T %v", err, err)
	}
	if apiErr.Status != 409 || apiErr.Code != "conflict" || apiErr.Field != "body.name" || apiErr.Message != "a service with this name exists" {
		t.Fatalf("%+v", apiErr)
	}
	if !strings.Contains(err.Error(), "conflict (HTTP 409)") || !strings.Contains(err.Error(), "[field body.name]") || strings.Contains(err.Error(), testToken) {
		t.Fatalf("message %q", err.Error())
	}
	if len(rec.requests) != 1 {
		t.Fatalf("a 409 is not retried: %d requests", len(rec.requests))
	}
}

func TestAnAnswerThatIsNotTheErrorShapeKeepsOnlyTheStatus(t *testing.T) {
	html := "<html>" + strings.Repeat("x", 10_000) + "</html>"
	rec := &recorder{answers: []func(http.ResponseWriter){func(w http.ResponseWriter) { w.WriteHeader(400); _, _ = io.WriteString(w, html) }}}
	c := newTestClient(t, rec, nil)
	_, err := c.GetService(context.Background(), "0190a5b0-0000-7000-8000-000000000001")
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Code != "http_400" || apiErr.Message != "Bad Request" || strings.Contains(err.Error(), "html") {
		t.Fatalf("err %v", err)
	}
}

func TestALongErrorMessageIsClippedAndControlCharactersRemoved(t *testing.T) {
	long := strings.Repeat("é", 400) + "\n\x1b[31m"
	payload, _ := json.Marshal(map[string]any{"error": map[string]any{"code": "validation_failed", "message": long}})
	rec := &recorder{answers: []func(http.ResponseWriter){jsonAnswer(400, string(payload))}}
	c := newTestClient(t, rec, nil)
	_, err := c.GetService(context.Background(), "0190a5b0-0000-7000-8000-000000000001")
	var apiErr *APIError
	if !errors.As(err, &apiErr) {
		t.Fatal(err)
	}
	if len(apiErr.Message) > maxErrorText+3 || strings.ContainsAny(apiErr.Message, "\n\x1b") || !strings.HasSuffix(apiErr.Message, "...") {
		t.Fatalf("message %q", apiErr.Message)
	}
	if !json.Valid([]byte(`"` + strings.TrimSuffix(apiErr.Message, "...") + `"`)) {
		t.Fatal("cut inside a character")
	}
}

func TestRetriesKeepTheIdempotencyKeyAndHonourRetryAfter(t *testing.T) {
	unavailable := func(w http.ResponseWriter) {
		w.Header().Set("Retry-After", "7")
		jsonAnswer(503, `{"error":{"code":"unavailable","message":"try later"}}`)(w)
	}
	limited := jsonAnswer(429, `{"error":{"code":"rate_limited","message":"slow down"}}`)
	rec := &recorder{answers: []func(http.ResponseWriter){unavailable, limited, jsonAnswer(201, serviceJSON)}}
	var waits []time.Duration
	c := newTestClient(t, rec, &waits)
	if _, err := c.CreateService(context.Background(), CreateServiceRequest{Name: "gateway", Type: "http", ManagedBy: "terraform"}); err != nil {
		t.Fatal(err)
	}
	if len(rec.requests) != 3 {
		t.Fatalf("%d requests", len(rec.requests))
	}
	if rec.requests[0].key == "" || rec.requests[1].key != rec.requests[0].key || rec.requests[2].key != rec.requests[0].key {
		t.Fatalf("keys %q %q %q", rec.requests[0].key, rec.requests[1].key, rec.requests[2].key)
	}
	if len(waits) != 2 || waits[0] != 7*time.Second || waits[1] != time.Second {
		t.Fatalf("waits %v", waits)
	}
}

func TestEveryCreateHasAKeyOfItsOwn(t *testing.T) {
	rec := &recorder{answers: []func(http.ResponseWriter){jsonAnswer(201, serviceJSON)}}
	c := newTestClient(t, rec, nil)
	for i := 0; i < 2; i++ {
		if _, err := c.CreateService(context.Background(), CreateServiceRequest{Name: "gateway", Type: "http", ManagedBy: "terraform"}); err != nil {
			t.Fatal(err)
		}
	}
	if rec.requests[0].key == rec.requests[1].key {
		t.Fatal("two creates share a key: the second would answer the first")
	}
}

func TestRetriesStopAfterMaxAttemptsAndWaitsAreCapped(t *testing.T) {
	answer := func(w http.ResponseWriter) {
		w.Header().Set("Retry-After", "86400")
		jsonAnswer(502, `{"error":{"code":"unavailable","message":"bad gateway"}}`)(w)
	}
	rec := &recorder{answers: []func(http.ResponseWriter){answer}}
	var waits []time.Duration
	c := newTestClient(t, rec, &waits)
	_, err := c.GetService(context.Background(), "0190a5b0-0000-7000-8000-000000000001")
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Status != 502 {
		t.Fatalf("err %v", err)
	}
	if len(rec.requests) != 4 || len(waits) != 3 {
		t.Fatalf("%d requests, %d waits", len(rec.requests), len(waits))
	}
	for _, w := range waits {
		if w != 30*time.Second {
			t.Fatalf("wait %v is not capped at 30 s", w)
		}
	}
}

func TestAnIdempotencyKeyInProgressIsRetriedOtherConflictsAreNot(t *testing.T) {
	rec := &recorder{answers: []func(http.ResponseWriter){
		jsonAnswer(409, `{"error":{"code":"idempotency_in_progress","message":"the first request is still running"}}`),
		jsonAnswer(201, serviceJSON),
	}}
	var waits []time.Duration
	c := newTestClient(t, rec, &waits)
	if _, err := c.CreateService(context.Background(), CreateServiceRequest{Name: "gateway", Type: "http", ManagedBy: "terraform"}); err != nil {
		t.Fatal(err)
	}
	if len(rec.requests) != 2 || waits[0] != 500*time.Millisecond {
		t.Fatalf("%d requests, waits %v", len(rec.requests), waits)
	}
}

func TestBadRequestsAreNotRetried(t *testing.T) {
	for _, status := range []int{400, 401, 403, 404, 413, 500} {
		rec := &recorder{answers: []func(http.ResponseWriter){jsonAnswer(status, `{"error":{"code":"x","message":"y"}}`)}}
		c := newTestClient(t, rec, nil)
		if _, err := c.GetService(context.Background(), "0190a5b0-0000-7000-8000-000000000001"); err == nil {
			t.Fatalf("%d: no error", status)
		}
		if len(rec.requests) != 1 {
			t.Fatalf("%d retried %d times", status, len(rec.requests))
		}
	}
}

func TestAContextThatEndsStopsTheRetries(t *testing.T) {
	rec := &recorder{answers: []func(http.ResponseWriter){jsonAnswer(503, `{"error":{"code":"unavailable","message":"later"}}`)}}
	srv := httptest.NewServer(rec)
	defer srv.Close()
	ctx, cancel := context.WithCancel(context.Background())
	c, err := New(Config{Endpoint: srv.URL, Token: testToken, HTTPClient: srv.Client(), Sleep: func(ctx context.Context, _ time.Duration) error {
		cancel()
		return ctx.Err()
	}})
	if err != nil {
		t.Fatal(err)
	}
	_, err = c.GetService(ctx, "0190a5b0-0000-7000-8000-000000000001")
	if !errors.Is(err, context.Canceled) || len(rec.requests) != 1 {
		t.Fatalf("err %v after %d requests", err, len(rec.requests))
	}
}

func TestATooLargeAnswerIsRefused(t *testing.T) {
	big := func(w http.ResponseWriter) {
		w.WriteHeader(200)
		_, _ = io.WriteString(w, `{"id":"`+strings.Repeat("a", MaxResponseBytes)+`"}`)
	}
	rec := &recorder{answers: []func(http.ResponseWriter){big}}
	c := newTestClient(t, rec, nil)
	_, err := c.GetService(context.Background(), "0190a5b0-0000-7000-8000-000000000001")
	if err == nil || !strings.Contains(err.Error(), "larger than") || len(rec.requests) != 1 {
		t.Fatalf("err %v", err)
	}
}

func TestAnAnswerThatIsNotJSONIsAnError(t *testing.T) {
	rec := &recorder{answers: []func(http.ResponseWriter){jsonAnswer(200, `<html>`)}}
	c := newTestClient(t, rec, nil)
	if _, err := c.GetService(context.Background(), "0190a5b0-0000-7000-8000-000000000001"); err == nil || !strings.Contains(err.Error(), "not the expected JSON") {
		t.Fatalf("err %v", err)
	}
}

func TestDeletingWhatIsGoneIsNoErrorOtherFailuresAre(t *testing.T) {
	rec := &recorder{answers: []func(http.ResponseWriter){jsonAnswer(404, `{"error":{"code":"not_found","message":"gone"}}`)}}
	c := newTestClient(t, rec, nil)
	if err := c.DeleteService(context.Background(), "0190a5b0-0000-7000-8000-000000000001"); err != nil {
		t.Fatal(err)
	}
	if err := c.DeleteCheck(context.Background(), "0190a5b0-0000-7000-8000-000000000002"); err != nil {
		t.Fatal(err)
	}
	rec2 := &recorder{answers: []func(http.ResponseWriter){jsonAnswer(403, `{"error":{"code":"insufficient_scope","message":"checks:write"}}`)}}
	c2 := newTestClient(t, rec2, nil)
	if err := c2.DeleteCheck(context.Background(), "0190a5b0-0000-7000-8000-000000000002"); err == nil {
		t.Fatal("a 403 on delete is an error")
	}
	if rec.requests[0].method != "DELETE" || rec.requests[1].path != "/api/v1/checks/0190a5b0-0000-7000-8000-000000000002" {
		t.Fatalf("%+v", rec.requests)
	}
}

func TestSetDepsSendsAnEmptyListNotNull(t *testing.T) {
	rec := &recorder{answers: []func(http.ResponseWriter){jsonAnswer(200, `[]`)}}
	c := newTestClient(t, rec, nil)
	if _, err := c.SetServiceDeps(context.Background(), "0190a5b0-0000-7000-8000-000000000001", nil); err != nil {
		t.Fatal(err)
	}
	if rec.requests[0].body != "[]" || rec.requests[0].method != "PUT" || rec.requests[0].path != "/api/v1/services/0190a5b0-0000-7000-8000-000000000001/deps" {
		t.Fatalf("%+v", rec.requests[0])
	}
}

func TestATransportErrorIsRetriedAndNamesNoToken(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	endpoint := srv.URL
	srv.Close() // nothing listens any more
	attempts := 0
	c, err := New(Config{Endpoint: endpoint, Token: testToken, Sleep: func(context.Context, time.Duration) error { attempts++; return nil }})
	if err != nil {
		t.Fatal(err)
	}
	_, err = c.GetService(context.Background(), "0190a5b0-0000-7000-8000-000000000001")
	if err == nil || strings.Contains(err.Error(), testToken) || attempts != 3 {
		t.Fatalf("err %v after %d waits", err, attempts)
	}
}

func TestEndpoints(t *testing.T) {
	good := map[string]string{
		"https://app.dozor.run":       "https://app.dozor.run",
		"https://app.dozor.run/":      "https://app.dozor.run",
		" https://self.example.test ": "https://self.example.test",
		"https://app.dozor.run:8443":  "https://app.dozor.run:8443",
		"http://127.0.0.1:3000":       "http://127.0.0.1:3000",
		"http://localhost:3000":       "http://localhost:3000",
		"http://[::1]:3000":           "http://[::1]:3000",
		"HTTPS://DOZOR.RUN":           "https://DOZOR.RUN",
		"http://127.10.0.1:3000/":     "http://127.10.0.1:3000",
	}
	for in, want := range good {
		u, err := ParseEndpoint(in)
		if err != nil || u.String() != want {
			t.Errorf("%q: %v %v", in, u, err)
		}
	}
	bad := []string{
		"", "dozor.run", "http://dozor.run", "http://10.0.0.1", "ftp://dozor.run", "https://app.dozor.run/api/v1", "https://app.dozor.run?x=1",
		"https://app.dozor.run#x", "https://user:pass@dozor.run", "https://", "//dozor.run", "https://app.dozor.run/?", "javascript:alert(1)",
		"http://localhost.evil.example", "http://127.0.0.1.nip.io",
	}
	for _, in := range bad {
		if _, err := ParseEndpoint(in); err == nil {
			t.Errorf("%q accepted", in)
		}
	}
}

func TestTokens(t *testing.T) {
	if err := CheckToken(testToken); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"", "dz ci", "dz_ci\r\nX-Evil: 1", "dz_ci_\x00", "dz_ci_é", strings.Repeat("a", MaxTokenLength+1)} {
		if err := CheckToken(bad); err == nil {
			t.Errorf("%q accepted", bad)
		} else if strings.Contains(err.Error(), bad) && bad != "" {
			t.Errorf("the error repeats the token: %v", err)
		}
	}
	if err := CheckToken(strings.Repeat("a", MaxTokenLength)); err != nil {
		t.Fatalf("exactly the maximum: %v", err)
	}
	if _, err := New(Config{Endpoint: "https://app.dozor.run", Token: ""}); err == nil {
		t.Fatal("a client without a token")
	}
	if _, err := New(Config{Endpoint: "http://dozor.run", Token: testToken}); err == nil {
		t.Fatal("a token over plain http")
	}
}

func TestRetryAfter(t *testing.T) {
	cases := map[string]time.Duration{"": 0, "0": 0, "-3": 0, "abc": 0, "Wed, 21 Oct 2026 07:28:00 GMT": 0, "2": 2 * time.Second, " 5 ": 5 * time.Second, "99999": time.Hour}
	for in, want := range cases {
		if got := retryAfter(in); got != want {
			t.Errorf("%q: %v, want %v", in, got, want)
		}
	}
}

func TestARedirectIsNeverFollowedAndTheTokenNeverLeaves(t *testing.T) {
	var elsewhere []string
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		elsewhere = append(elsewhere, r.Header.Get("Authorization"))
		jsonAnswer(200, serviceJSON)(w)
	}))
	defer target.Close()
	for _, status := range []int{301, 302, 307, 308} {
		redirect := func(w http.ResponseWriter) {
			w.Header().Set("Location", target.URL+"/api/v1/services/0190a5b0-0000-7000-8000-000000000001")
			w.WriteHeader(status)
		}
		rec := &recorder{answers: []func(http.ResponseWriter){redirect}}
		c := newTestClient(t, rec, nil)
		_, err := c.GetService(context.Background(), "0190a5b0-0000-7000-8000-000000000001")
		if err == nil || !strings.Contains(err.Error(), "redirect") || strings.Contains(err.Error(), target.URL) || strings.Contains(err.Error(), testToken) {
			t.Fatalf("%d: err %v", status, err)
		}
		if len(rec.requests) != 1 {
			t.Fatalf("%d: a redirect is retried: %d requests", status, len(rec.requests))
		}
	}
	if len(elsewhere) != 0 {
		t.Fatalf("the redirect was followed: %v", elsewhere)
	}
}

func TestTheGivenHTTPClientIsNotChanged(t *testing.T) {
	given := &http.Client{Timeout: time.Second}
	if _, err := New(Config{Endpoint: "https://app.dozor.run", Token: testToken, HTTPClient: given}); err != nil {
		t.Fatal(err)
	}
	if given.CheckRedirect != nil {
		t.Fatal("New changed the client of the caller")
	}
}

func TestACreateThatRunsOutOfAttemptsMayHaveHappened(t *testing.T) {
	for _, answer := range []func(http.ResponseWriter){
		jsonAnswer(504, `{"error":{"code":"unavailable","message":"timeout"}}`),
		jsonAnswer(409, `{"error":{"code":"idempotency_in_progress","message":"running"}}`),
	} {
		rec := &recorder{answers: []func(http.ResponseWriter){answer}}
		c := newTestClient(t, rec, nil)
		_, err := c.CreateService(context.Background(), CreateServiceRequest{Name: "gateway", Type: "http", ManagedBy: "terraform"})
		var apiErr *APIError
		if err == nil || !strings.Contains(err.Error(), "may already exist") || !errors.As(err, &apiErr) || len(rec.requests) != 4 {
			t.Fatalf("err %v after %d requests", err, len(rec.requests))
		}
	}
	// A read that runs out says nothing of the kind; a create refused outright neither.
	rec := &recorder{answers: []func(http.ResponseWriter){jsonAnswer(504, `{"error":{"code":"unavailable","message":"timeout"}}`)}}
	if _, err := newTestClient(t, rec, nil).GetService(context.Background(), "0190a5b0-0000-7000-8000-000000000001"); err == nil || strings.Contains(err.Error(), "may already exist") {
		t.Fatalf("read: %v", err)
	}
	rec = &recorder{answers: []func(http.ResponseWriter){jsonAnswer(400, `{"error":{"code":"validation_failed","message":"no"}}`)}}
	if _, err := newTestClient(t, rec, nil).CreateService(context.Background(), CreateServiceRequest{}); err == nil || strings.Contains(err.Error(), "may already exist") {
		t.Fatalf("refused create: %v", err)
	}
}
