// Package client calls the Dozor management API with an API token (`Authorization: Bearer dz_ci_...`).
//
// Only the operations the public OpenAPI document (GET /api/v1/openapi.json) lists for API tokens are called; their paths and bodies
// follow the zod contracts of @dozor/contracts that the document is generated from. Errors of the API are
// `{"error":{"code","message","field"?}}` and become *APIError. Neither the token nor request values ever appear in an error.
package client

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// APIPrefix is the path every management endpoint lives under.
const APIPrefix = "/api/v1"

// MaxResponseBytes bounds what is read of one answer: the largest answer the provider reads is one service or check.
const MaxResponseBytes = 4 << 20

// MaxTokenLength bounds the API token (a Dozor token is `dz_ci_` + 49 characters).
const MaxTokenLength = 512

// Config of a Client.
type Config struct {
	// Endpoint is the origin of the API of the company's region: scheme and host (and port), no path. https, or http on loopback.
	Endpoint string
	// Token is the API token of the company.
	Token string
	// UserAgent is sent as is.
	UserAgent string
	// HTTPClient defaults to a client with a 60 s timeout.
	HTTPClient *http.Client
	// MaxAttempts of one call (retries of 429, 502, 503, 504 and transport errors); default 4.
	MaxAttempts int
	// MaxWait caps one wait between attempts (also a Retry-After of the server); default 30 s.
	MaxWait time.Duration
	// Sleep waits between attempts; tests replace it. Default: a timer that stops when ctx ends.
	Sleep func(ctx context.Context, d time.Duration) error
}

// Client of the Dozor API. Safe for concurrent use.
type Client struct {
	base        *url.URL
	token       string
	userAgent   string
	http        *http.Client
	maxAttempts int
	maxWait     time.Duration
	sleep       func(ctx context.Context, d time.Duration) error
}

// APIError is an error answer of the API.
type APIError struct {
	Status  int
	Code    string
	Message string
	Field   string
}

func (e *APIError) Error() string {
	s := fmt.Sprintf("dozor API: %s (HTTP %d)", e.Code, e.Status)
	if e.Message != "" {
		s += ": " + e.Message
	}
	if e.Field != "" {
		s += " [field " + e.Field + "]"
	}
	return s
}

// IsNotFound reports whether err is a 404 of the API (the object does not exist or the token does not see it).
func IsNotFound(err error) bool {
	var apiErr *APIError
	return errors.As(err, &apiErr) && apiErr.Status == http.StatusNotFound
}

// ParseEndpoint checks an endpoint and returns its origin: https, or http on a loopback host; no credentials, path, query or fragment.
// A token sent over plain HTTP to another host could be read on the way.
func ParseEndpoint(raw string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" || u.Opaque != "" {
		return nil, errors.New("the endpoint is not an absolute URL")
	}
	if u.User != nil {
		return nil, errors.New("the endpoint must not carry credentials")
	}
	if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" || u.ForceQuery {
		return nil, errors.New("the endpoint is an origin only (scheme, host, port), without a path such as /api/v1")
	}
	switch u.Scheme {
	case "https":
	case "http":
		if !isLoopback(u.Hostname()) {
			return nil, errors.New("the endpoint must be https (plain http only on a loopback host)")
		}
	default:
		return nil, errors.New("the endpoint must be https (plain http only on a loopback host)")
	}
	return &url.URL{Scheme: u.Scheme, Host: u.Host}, nil
}

func isLoopback(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// CheckToken refuses a token that cannot be sent as a header value (empty, too long, whitespace or control characters).
func CheckToken(token string) error {
	if token == "" {
		return errors.New("the API token is empty")
	}
	if len(token) > MaxTokenLength {
		return fmt.Errorf("the API token is longer than %d characters", MaxTokenLength)
	}
	for _, r := range token {
		if r <= ' ' || r >= 0x7f {
			return errors.New("the API token may contain only visible ASCII characters")
		}
	}
	return nil
}

// New checks the configuration and makes a client.
func New(cfg Config) (*Client, error) {
	base, err := ParseEndpoint(cfg.Endpoint)
	if err != nil {
		return nil, err
	}
	if err := CheckToken(cfg.Token); err != nil {
		return nil, err
	}
	c := &Client{
		base:        base,
		token:       cfg.Token,
		userAgent:   cfg.UserAgent,
		http:        cfg.HTTPClient,
		maxAttempts: cfg.MaxAttempts,
		maxWait:     cfg.MaxWait,
		sleep:       cfg.Sleep,
	}
	// Redirects are never followed: net/http keeps the Authorization header on a redirect to the same host, also from https to
	// http, so the token could leave in clear text. A 3xx answer becomes an error (see once). The client given in the
	// configuration is copied, never changed.
	if c.http == nil {
		c.http = &http.Client{Timeout: 60 * time.Second}
	} else {
		copied := *c.http
		c.http = &copied
	}
	c.http.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	if c.maxAttempts <= 0 {
		c.maxAttempts = 4
	}
	if c.maxWait <= 0 {
		c.maxWait = 30 * time.Second
	}
	if c.sleep == nil {
		c.sleep = sleepContext
	}
	return c, nil
}

func sleepContext(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// newIdempotencyKey makes the Idempotency-Key of one create: the same key on every attempt, so a retry after a lost answer returns
// the first answer instead of creating a second object.
func newIdempotencyKey() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return "tf-" + hex.EncodeToString(b[:]), nil
}

// PathEscape escapes one path segment (an id).
func PathEscape(segment string) string {
	return url.PathEscape(segment)
}

// Do sends one request and decodes a JSON answer into out (nil: the answer is not read). A POST carries an Idempotency-Key.
func (c *Client) Do(ctx context.Context, method, path string, body, out any) error {
	var payload []byte
	if body != nil {
		var err error
		payload, err = json.Marshal(body)
		if err != nil {
			return fmt.Errorf("encoding the request: %w", err)
		}
	}
	key := ""
	if method == http.MethodPost {
		var err error
		if key, err = newIdempotencyKey(); err != nil {
			return fmt.Errorf("making an idempotency key: %w", err)
		}
	}
	// `path` is built from segments escaped with PathEscape; parsing keeps that escaping (RawPath).
	if !strings.HasPrefix(path, "/") || strings.ContainsAny(path, "?#") {
		return fmt.Errorf("invalid API path")
	}
	target, err := url.Parse(c.base.String() + APIPrefix + path)
	if err != nil {
		return fmt.Errorf("invalid API path: %w", err)
	}

	var last error
	for attempt := 1; attempt <= c.maxAttempts; attempt++ {
		wait, err := c.once(ctx, method, target, payload, key, out)
		if err == nil {
			return nil
		}
		last = err
		if wait < 0 {
			break
		}
		if attempt == c.maxAttempts {
			if key != "" {
				// The last answer was one that is retried (a timeout, a busy key, a lost connection): the create may have
				// happened on the server all the same.
				return fmt.Errorf("%w; the object may already exist: look for it (and import it) before applying again", last)
			}
			break
		}
		if wait == 0 {
			wait = backoff(attempt)
		}
		if wait > c.maxWait {
			wait = c.maxWait
		}
		if err := c.sleep(ctx, wait); err != nil {
			return errors.Join(last, err)
		}
	}
	return last
}

func backoff(attempt int) time.Duration {
	return time.Duration(500*(1<<(attempt-1))) * time.Millisecond
}

// once sends one attempt. wait < 0: do not retry; 0: retry after the backoff; > 0: retry after that long (Retry-After).
func (c *Client) once(ctx context.Context, method string, target *url.URL, payload []byte, key string, out any) (time.Duration, error) {
	var reader io.Reader
	if payload != nil {
		reader = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(ctx, method, target.String(), reader)
	if err != nil {
		return -1, fmt.Errorf("making the request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/json")
	if c.userAgent != "" {
		req.Header.Set("User-Agent", c.userAgent)
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	res, err := c.http.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return -1, ctx.Err()
		}
		// The error of net/http names the URL (no token: it is a header). A create is retried with the same key.
		return 0, fmt.Errorf("%s %s: %w", method, target.Path, unwrapURLError(err))
	}
	defer func() {
		// The rest of a body is drained (bounded) so the connection can be reused; nothing to report.
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, MaxResponseBytes))
		_ = res.Body.Close()
	}()
	data, err := io.ReadAll(io.LimitReader(res.Body, MaxResponseBytes+1))
	if err != nil {
		return 0, fmt.Errorf("%s %s: reading the answer: %w", method, target.Path, err)
	}
	if len(data) > MaxResponseBytes {
		return -1, fmt.Errorf("%s %s: the answer is larger than %d bytes", method, target.Path, MaxResponseBytes)
	}
	if res.StatusCode >= 300 && res.StatusCode < 400 {
		// Not followed (see New): the endpoint is wrong (http instead of https, an old host, a proxy). The Location is not
		// repeated: it is whatever the other side chose to send.
		return -1, fmt.Errorf("%s %s: the API answered a redirect (HTTP %d), which is not followed: check that the endpoint is the "+
			"https origin of the API of the region", method, target.Path, res.StatusCode)
	}
	if res.StatusCode >= 200 && res.StatusCode < 300 {
		if out == nil || res.StatusCode == http.StatusNoContent {
			return -1, nil
		}
		if err := json.Unmarshal(data, out); err != nil {
			return -1, fmt.Errorf("%s %s: the answer is not the expected JSON: %w", method, target.Path, err)
		}
		return -1, nil
	}
	apiErr := parseError(res.StatusCode, data)
	switch {
	case res.StatusCode == http.StatusTooManyRequests,
		res.StatusCode == http.StatusBadGateway,
		res.StatusCode == http.StatusServiceUnavailable,
		res.StatusCode == http.StatusGatewayTimeout,
		res.StatusCode == http.StatusConflict && apiErr.Code == "idempotency_in_progress":
		return retryAfter(res.Header.Get("Retry-After")), apiErr
	default:
		return -1, apiErr
	}
}

func unwrapURLError(err error) error {
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		return urlErr.Err
	}
	return err
}

// retryAfter reads a Retry-After of whole seconds; anything else (absent, a date, garbage) means the backoff.
func retryAfter(v string) time.Duration {
	n, err := strconv.Atoi(strings.TrimSpace(v))
	if err != nil || n <= 0 {
		return 0
	}
	if n > 3600 {
		n = 3600
	}
	return time.Duration(n) * time.Second
}

// maxErrorText bounds what of an error answer is kept (a proxy may answer a whole HTML page).
const maxErrorText = 500

func parseError(status int, data []byte) *APIError {
	var envelope struct {
		Error *struct {
			Code    string `json:"code"`
			Message string `json:"message"`
			Field   string `json:"field"`
		} `json:"error"`
	}
	if json.Unmarshal(data, &envelope) == nil && envelope.Error != nil && envelope.Error.Code != "" {
		return &APIError{Status: status, Code: clip(envelope.Error.Code), Message: clip(envelope.Error.Message), Field: clip(envelope.Error.Field)}
	}
	// Not the error shape of the API (a proxy, a balancer): only the status is reported.
	return &APIError{Status: status, Code: "http_" + strconv.Itoa(status), Message: http.StatusText(status)}
}

func clip(s string) string {
	s = strings.Map(func(r rune) rune {
		if r < ' ' || r == 0x7f {
			return ' '
		}
		return r
	}, s)
	if len(s) > maxErrorText {
		// Cut on a rune boundary.
		cut := maxErrorText
		for cut > 0 && !utf8RuneStart(s[cut]) {
			cut--
		}
		return s[:cut] + "..."
	}
	return s
}

func utf8RuneStart(b byte) bool { return b&0xC0 != 0x80 }
