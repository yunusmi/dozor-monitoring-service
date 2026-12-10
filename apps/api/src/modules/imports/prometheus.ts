// Prometheus: alert rules and blackbox targets. Read as JSON only (no YAML parser may be added in T-084, json.ts):
//  - a rule file converted to JSON: `{groups: [{name, rules: [{alert | record, expr, for}]}]}`;
//  - the answer of GET /api/v1/rules: `{status, data: {groups: [{name, rules: [{type, name, query}]}]}}`;
//  - the answer of GET /api/v1/targets: `{status, data: {activeTargets: [{labels, discoveredLabels, scrapeUrl, scrapePool}]}}`.
// A URL import fetches both API answers (sources.ts). Alert rules go through promql.ts; recording rules and ordinary scrape targets
// are counted in one skipped entry each (Dozor does not scrape metrics; listing hundreds of them would only hide the rest).
import { FormatError, type Json, type JsonRecord, isRecord, list, rec, records, str } from './json.ts';
import { MAX_OBJECTS } from './limits.ts';
import { cleanName, type Discovery, type Skip, type SourceObject } from './model.ts';
import { planProbes, type Probe, type ProbeSource, targetProbe } from './promql.ts';

interface Rule {
  readonly object: SourceObject;
  readonly expressions: readonly string[];
}

interface Read {
  readonly rules: Rule[];
  readonly probes: { readonly object: SourceObject; readonly probe: Probe | null }[];
  recording: number;
  scrapeTargets: number;
}

function readGroups(groups: readonly Json[], read: Read, api: boolean): void {
  let index = 0;
  for (const group of records(groups)) {
    for (const rule of records(list(group, 'rules'))) {
      index += 1;
      const recording = api ? str(rule, 'type') === 'recording' : str(rule, 'record') !== undefined;
      if (recording) {
        read.recording += 1;
        continue;
      }
      const name = api ? str(rule, 'name') : str(rule, 'alert');
      const expression = api ? str(rule, 'query') : str(rule, 'expr');
      read.rules.push({ object: { kind: 'alert_rule', name: cleanName(name, `rule ${String(index)}`) }, expressions: expression === undefined ? [] : [expression] });
    }
  }
}

function readTargets(targets: readonly Json[], read: Read): void {
  let index = 0;
  for (const target of records(targets)) {
    const scrapeUrl = str(target, 'scrapeUrl') ?? '';
    const discovered = rec(target, 'discoveredLabels');
    const labels = rec(target, 'labels');
    const param = discovered === undefined ? undefined : str(discovered, '__param_target');
    const isProbe = /\/probe(?:\?|$)/.test(scrapeUrl) || param !== undefined;
    if (!isProbe) {
      read.scrapeTargets += 1;
      continue;
    }
    index += 1;
    const address = param ?? (labels === undefined ? undefined : str(labels, 'instance')) ?? '';
    const module = (discovered === undefined ? undefined : str(discovered, '__param_module')) ?? (/[?&]module=([A-Za-z0-9_-]{1,64})/.exec(scrapeUrl)?.[1] ?? 'http_2xx');
    read.probes.push({ object: { kind: 'probe_target', name: cleanName(address, `probe ${String(index)}`) }, probe: targetProbe(address, module.toLowerCase()) });
  }
}

/** Reads one document of any of the three forms into `read`; a document of none of them is not a Prometheus export. */
export function readPrometheus(doc: Json, read: Read): void {
  if (!isRecord(doc)) throw new FormatError('wrong_source');
  const groups = list(doc, 'groups');
  if (groups !== undefined) {
    readGroups(groups, read, false);
    return;
  }
  const data: JsonRecord | undefined = rec(doc, 'data');
  const apiGroups = data === undefined ? undefined : list(data, 'groups');
  const activeTargets = data === undefined ? undefined : list(data, 'activeTargets');
  if (apiGroups === undefined && activeTargets === undefined) throw new FormatError('wrong_source');
  if (apiGroups !== undefined) readGroups(apiGroups, read, true);
  if (activeTargets !== undefined) readTargets(activeTargets, read);
}

export const newRead = (): Read => ({ rules: [], probes: [], recording: 0, scrapeTargets: 0 });

/** The discovery of what was read from one or more documents. */
export function discoverPrometheus(read: Read): Discovery {
  if (read.rules.length + read.probes.length > MAX_OBJECTS) throw new FormatError('too_many_objects');
  const found: SourceObject[] = [...read.rules.map((r) => r.object), ...read.probes.map((p) => p.object)];
  const skipped: Skip[] = [];
  // A probe target is planned with its probe; one of a module Dozor has no check for is skipped here.
  const fromTargets: ProbeSource[] = read.probes.flatMap(({ object, probe }) => {
    if (probe === null) {
      skipped.push({ ...object, reason: 'a blackbox probe of this module is not imported' });
      return [];
    }
    return [{ object, expressions: [], probes: [probe] }];
  });
  const { services, skipped: custom } = planProbes([...read.rules, ...fromTargets], 'Prometheus');
  skipped.push(...custom);
  if (read.recording > 0) skipped.push({ kind: 'recording_rule', name: `${String(read.recording)} recording rules`, reason: 'recording rules are not imported' });
  if (read.scrapeTargets > 0) skipped.push({ kind: 'scrape_target', name: `${String(read.scrapeTargets)} scrape targets`, reason: 'Dozor does not scrape metrics: these targets stay in Prometheus' });
  return { found, services, schedules: [], policies: [], skipped };
}
