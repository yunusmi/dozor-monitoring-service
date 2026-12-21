package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
)

// The validators are shallow on purpose: they catch what would otherwise make a plan that can never converge (an id in upper case,
// a config that is not a JSON object) or a request that is plainly wrong. The API is the only judge of everything else (the zod
// contracts with their refinements); its error names the field.

var uuidPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// isUUID: lower case only. The API answers ids in lower case, so an id in upper case would show a change on every plan.
func isUUID(s string) bool { return uuidPattern.MatchString(s) }

// uuidShaped is the rule of NameNotUuid: a service name that looks like an id (any case) is refused.
func uuidShaped(s string) bool { return uuidPattern.MatchString(strings.ToLower(strings.TrimSpace(s))) }

type stringCheck struct {
	description string
	check       func(string) error
}

func (v stringCheck) Description(context.Context) string         { return v.description }
func (v stringCheck) MarkdownDescription(context.Context) string { return v.description }
func (v stringCheck) ValidateString(_ context.Context, req validator.StringRequest, resp *validator.StringResponse) {
	if req.ConfigValue.IsNull() || req.ConfigValue.IsUnknown() {
		return
	}
	if err := v.check(req.ConfigValue.ValueString()); err != nil {
		resp.Diagnostics.AddAttributeError(req.Path, "Invalid value", err.Error())
	}
}

func uuidValidator() validator.String {
	return stringCheck{description: "an id in lower case", check: func(s string) error {
		if !isUUID(s) {
			return fmt.Errorf("must be an id in lower case (8-4-4-4-12 hex digits)")
		}
		return nil
	}}
}

func oneOfValidator(values ...string) validator.String {
	return stringCheck{description: "one of " + strings.Join(values, ", "), check: func(s string) error {
		for _, v := range values {
			if s == v {
				return nil
			}
		}
		return fmt.Errorf("must be one of: %s", strings.Join(values, ", "))
	}}
}

// textValidator is the `text(max, min)` of the contracts: a length in UTF-16 code units (what zod counts), no NUL, not blank when
// at least one character is required.
func textValidator(minChars, maxChars int) validator.String {
	return stringCheck{description: fmt.Sprintf("%d to %d characters", minChars, maxChars), check: func(s string) error {
		if strings.ContainsRune(s, 0) || !utf8.ValidString(s) {
			return fmt.Errorf("must be valid text without NUL characters")
		}
		n := 0
		for _, r := range s {
			n++
			if r >= 0x10000 {
				n++
			}
		}
		if n < minChars || n > maxChars {
			return fmt.Errorf("must be %d to %d characters long", minChars, maxChars)
		}
		if minChars >= 1 && strings.TrimSpace(s) == "" {
			return fmt.Errorf("must not be blank")
		}
		return nil
	}}
}

func serviceNameValidator() validator.String {
	text := textValidator(1, 120)
	return stringCheck{description: "1 to 120 characters, not shaped like an id", check: func(s string) error {
		if err := text.(stringCheck).check(s); err != nil {
			return err
		}
		if uuidShaped(s) {
			return fmt.Errorf("must not look like an id")
		}
		return nil
	}}
}

// MaxConfigBytes bounds the JSON of a check config (the largest config of the contracts is far smaller).
const MaxConfigBytes = 64 << 10

// MaxConfigDepth bounds the nesting of a check config.
const MaxConfigDepth = 16

func configValidator() validator.String {
	return stringCheck{description: "a JSON object (use jsonencode)", check: func(s string) error {
		_, err := parseConfig(s)
		return err
	}}
}

// parseConfig reads a check config: one JSON object, bounded in size and depth.
func parseConfig(s string) (map[string]any, error) {
	if len(s) > MaxConfigBytes {
		return nil, fmt.Errorf("the config is larger than %d bytes", MaxConfigBytes)
	}
	if depthOf(s) > MaxConfigDepth {
		return nil, fmt.Errorf("the config is nested deeper than %d levels", MaxConfigDepth)
	}
	dec := json.NewDecoder(strings.NewReader(s))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, fmt.Errorf("the config is not valid JSON (use jsonencode)")
	}
	if dec.More() {
		return nil, fmt.Errorf("the config is more than one JSON value")
	}
	if _, err := dec.Token(); err == nil {
		return nil, fmt.Errorf("the config is more than one JSON value")
	}
	obj, ok := v.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("the config must be a JSON object such as jsonencode({ method = \"GET\", ... })")
	}
	return obj, nil
}

// depthOf counts the deepest nesting of brackets outside strings, without parsing (so a hostile depth never reaches the decoder).
func depthOf(s string) int {
	depth, deepest := 0, 0
	inString, escaped := false, false
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case inString && escaped:
			escaped = false
		case inString && c == '\\':
			escaped = true
		case inString && c == '"':
			inString = false
		case inString:
		case c == '"':
			inString = true
		case c == '{' || c == '[':
			depth++
			if depth > deepest {
				deepest = depth
			}
		case c == '}' || c == ']':
			depth--
		}
	}
	return deepest
}

type int64Range struct{ min, max int64 }

func (v int64Range) Description(context.Context) string {
	return fmt.Sprintf("between %d and %d", v.min, v.max)
}
func (v int64Range) MarkdownDescription(ctx context.Context) string { return v.Description(ctx) }
func (v int64Range) ValidateInt64(_ context.Context, req validator.Int64Request, resp *validator.Int64Response) {
	if req.ConfigValue.IsNull() || req.ConfigValue.IsUnknown() {
		return
	}
	if n := req.ConfigValue.ValueInt64(); n < v.min || n > v.max {
		resp.Diagnostics.AddAttributeError(req.Path, "Invalid value", fmt.Sprintf("must be between %d and %d", v.min, v.max))
	}
}

// setOfStrings checks the size of a set and each known element.
type setOfStrings struct {
	min, max int
	element  func(string) error
	what     string
}

func (v setOfStrings) Description(context.Context) string {
	return fmt.Sprintf("%d to %d %s", v.min, v.max, v.what)
}
func (v setOfStrings) MarkdownDescription(ctx context.Context) string { return v.Description(ctx) }
func (v setOfStrings) ValidateSet(_ context.Context, req validator.SetRequest, resp *validator.SetResponse) {
	if req.ConfigValue.IsNull() || req.ConfigValue.IsUnknown() {
		return
	}
	elems := req.ConfigValue.Elements()
	if len(elems) < v.min || len(elems) > v.max {
		resp.Diagnostics.AddAttributeError(req.Path, "Invalid value", fmt.Sprintf("must hold %d to %d %s", v.min, v.max, v.what))
		return
	}
	for _, e := range elems {
		s, ok := stringOf(e)
		if !ok {
			continue
		}
		if err := v.element(s); err != nil {
			resp.Diagnostics.AddAttributeError(req.Path, "Invalid value", err.Error())
		}
	}
}

var runFromPattern = regexp.MustCompile(`^(?:[a-z]{2,10}|agent:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`)

func runFromElement(s string) error {
	if !runFromPattern.MatchString(s) {
		return fmt.Errorf("%q is not a location: a cloud region such as fra, hel, msk, or agent:<id of the agent>", s)
	}
	return nil
}

func uuidElement(s string) error {
	if !isUUID(s) {
		return fmt.Errorf("every element must be an id in lower case")
	}
	return nil
}

// mapKeysUUID checks the keys of the envs map (environment ids) and its size.
type mapKeysUUID struct{ max int }

func (v mapKeysUUID) Description(context.Context) string {
	return fmt.Sprintf("at most %d environments, keyed by environment id", v.max)
}
func (v mapKeysUUID) MarkdownDescription(ctx context.Context) string { return v.Description(ctx) }
func (v mapKeysUUID) ValidateMap(_ context.Context, req validator.MapRequest, resp *validator.MapResponse) {
	if req.ConfigValue.IsNull() || req.ConfigValue.IsUnknown() {
		return
	}
	elems := req.ConfigValue.Elements()
	if len(elems) > v.max {
		resp.Diagnostics.AddAttributeError(req.Path, "Invalid value", fmt.Sprintf("at most %d environments", v.max))
	}
	for key := range elems {
		if !isUUID(key) {
			resp.Diagnostics.AddAttributeError(req.Path, "Invalid environment id", "every key of envs must be the id of an environment, in lower case")
		}
	}
}
