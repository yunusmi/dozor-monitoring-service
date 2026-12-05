// Grafana: alert rules and dashboards, as JSON.
//  - the answer of GET /api/v1/provisioning/alert-rules (what a URL import fetches): `[{uid, title, data: [{model: {expr}}]}]`;
//  - an alert-rule export file: `{apiVersion, groups: [{name, rules: [{uid, title, data}]}], contactPoints?, policies?}`;
//  - a dashboard: `{dashboard: {title, panels}}` or the dashboard itself `{title, panels: [{title, targets: [{expr}], panels?}]}`.
// The PromQL of a rule or a panel goes through promql.ts. Contact points and notification policies are found and skipped (they hold
// credentials); a query of a server-side expression (`__expr__`: math, reduce, threshold) names no address and is not read.
import { FormatError, type Json, type JsonRecord, isList, isRecord, list, rec, records, str } from './json.ts';
import { MAX_OBJECTS } from './limits.ts';
import { cleanName, type Discovery, type Skip, type SourceObject } from './model.ts';
import { planProbes, type ProbeSource } from './promql.ts';

function ruleExpressions(rule: JsonRecord): string[] {
  const out: string[] = [];
  for (const query of records(list(rule, 'data'))) {
    if (str(query, 'datasourceUid') === '__expr__') continue;
    const model = rec(query, 'model');
    const expr = model === undefined ? undefined : str(model, 'expr');
    if (expr !== undefined) out.push(expr);
  }
  return out;
}

function panelExpressions(panel: JsonRecord): string[] {
  return records(list(panel, 'targets')).flatMap((target) => {
    const expr = str(target, 'expr');
    return expr === undefined ? [] : [expr];
  });
}

/** Panels of a dashboard, the ones inside a row (one level, as Grafana nests them) included. */
function panelsOf(dashboard: JsonRecord): JsonRecord[] {
  return records(list(dashboard, 'panels')).flatMap((panel) => [panel, ...records(list(panel, 'panels'))]);
}

export function discoverGrafana(doc: Json): Discovery {
  const sources: ProbeSource[] = [];
  const others: Skip[] = [];
  const ruleOf = (rule: JsonRecord, index: number): ProbeSource => ({
    object: { kind: 'alert_rule', name: cleanName(str(rule, 'title'), `rule ${String(index)}`) },
    expressions: ruleExpressions(rule),
  });
  if (isList(doc)) {
    records(doc).forEach((rule, i) => sources.push(ruleOf(rule, i + 1)));
  } else if (isRecord(doc) && list(doc, 'groups') !== undefined) {
    let index = 0;
    for (const group of records(list(doc, 'groups'))) {
      for (const rule of records(list(group, 'rules'))) {
        index += 1;
        sources.push(ruleOf(rule, index));
      }
    }
    records(list(doc, 'contactPoints')).forEach((point, i) => {
      others.push({ kind: 'contact_point', name: cleanName(str(point, 'name'), `contact point ${String(i + 1)}`), reason: 'notification channels are not imported (they hold credentials)' });
    });
    records(list(doc, 'policies')).forEach((_policy, i) => {
      others.push({ kind: 'notification_policy', name: `notification policy ${String(i + 1)}`, reason: 'notification policies are not imported' });
    });
  } else if (isRecord(doc) && (rec(doc, 'dashboard') !== undefined || list(doc, 'panels') !== undefined)) {
    const dashboard = rec(doc, 'dashboard') ?? doc;
    panelsOf(dashboard).forEach((panel, i) => {
      if (str(panel, 'type') === 'row') return;
      sources.push({ object: { kind: 'panel', name: cleanName(str(panel, 'title'), `panel ${String(i + 1)}`) }, expressions: panelExpressions(panel) });
    });
  } else {
    throw new FormatError('wrong_source');
  }
  if (sources.length + others.length > MAX_OBJECTS) throw new FormatError('too_many_objects');
  const found: SourceObject[] = [...sources.map((s) => s.object), ...others.map(({ kind, name }) => ({ kind, name }))];
  const { services, skipped } = planProbes(sources, 'Grafana');
  return { found, services, schedules: [], policies: [], skipped: [...skipped, ...others] };
}
