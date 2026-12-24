import { failurePath, rootCauses, transitiveDependents, unconfirmedDependents, wouldCreateCycle, type DepEdge } from '@dozor/core/config';
import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { Field } from '@dozor/ui/field';
import { Select } from '@dozor/ui/select';
import { StatusDot } from '@dozor/ui/status-dot';
import { Table, Td, Th } from '@dozor/ui/table';
import { Tag } from '@dozor/ui/tag';
import { Graph } from '@phosphor-icons/react/dist/ssr/Graph';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ActionError, QueryState, isApiError, listQueryTexts, queryKey, useActor, useCompanyScope, useI18n, useSession } from '../../app/public';
import { MAX_DRAWN_NODES, NODE_H, NODE_W, edgePath, layoutGraph, neighbour, type Layout } from './layout';
import { messages, type GraphT } from './messages';
import { canEditDependencies } from './rules';
import type { GraphData, GraphNode, GraphSource } from './source';
import { useGraphSource } from './useGraphSource';
import './graph.css';

/** The list shows this many rows at first; more on request, so a graph of thousands of links stays usable. */
export const PAGE_ROWS = 200;
const NAME_SHOWN = 22;

const STATE_TEXT = { ok: 'stateOk', warning: 'stateWarning', critical: 'stateCritical', no_data: 'stateNoData', maintenance: 'stateMaintenance' } as const;
function stateText(t: GraphT, state: string | undefined): string {
  return state !== undefined && Object.hasOwn(STATE_TEXT, state) ? t(STATE_TEXT[state as keyof typeof STATE_TEXT]) : t('stateUnknown');
}
/** A failure marks a service; a grey dot is a healthy or quiet one (maintenance, no data), the accent is for problems only. */
function dotOf(state: string | undefined): 'healthy' | 'degraded' | 'problem' | 'unknown' {
  return state === 'critical' ? 'problem' : state === 'warning' ? 'degraded' : state === 'ok' || state === 'maintenance' ? 'healthy' : 'unknown';
}
const isFailed = (state: string | undefined): boolean => state === 'critical' || state === 'warning';
const edgeKey = (e: { from: string; to: string }): string => `${e.from}\u0000${e.to}`;
const shortName = (name: string): string => (name.length > NAME_SHOWN ? `${name.slice(0, NAME_SHOWN - 1)}…` : name);

interface Model {
  readonly nodes: readonly GraphNode[];
  /** Nodes by name in the order of the active language. */
  readonly sortedNodes: readonly GraphNode[];
  readonly sortedEdges: readonly DepEdge[];
  readonly byId: ReadonlyMap<string, GraphNode>;
  readonly name: (id: string) => string;
  readonly edges: readonly DepEdge[];
  /** id -> the edges it depends through / the edges that depend on it. */
  readonly depsOf: ReadonlyMap<string, readonly DepEdge[]>;
  readonly dependentsOf: ReadonlyMap<string, readonly DepEdge[]>;
  /** The cycle a confirmation of the edge would close, or null; computed once per edge. */
  readonly cycleOf: (edge: DepEdge) => readonly string[] | null;
  readonly layout: Layout;
  readonly failed: ReadonlySet<string>;
  readonly roots: ReadonlySet<string>;
}

function group(edges: readonly DepEdge[], key: 'from' | 'to'): ReadonlyMap<string, readonly DepEdge[]> {
  const map = new Map<string, DepEdge[]>();
  for (const e of edges) {
    const list = map.get(e[key]);
    if (list === undefined) map.set(e[key], [e]);
    else list.push(e);
  }
  return map;
}

/** Everything derived from the graph is computed here, once per answer (and language), never per render. */
function useModel(raw: GraphData): Model {
  const hidden = messages.useT()('hiddenService');
  const { locale } = useI18n();
  return useMemo(() => {
    const data = { edges: raw.edges, nodes: raw.nodes.map((n) => n.hidden ? { ...n, name: hidden, state: undefined } : n) };
    const collator = new Intl.Collator(locale);
    const byId = new Map(data.nodes.map((n) => [n.id, n] as const));
    // an edge to a service the graph does not list (another environment) cannot be drawn or followed
    const edges = data.edges.filter((e) => byId.has(e.from) && byId.has(e.to));
    const failed = new Set(data.nodes.filter((n) => isFailed(n.state)).map((n) => n.id));
    const name = (id: string): string => byId.get(id)?.name ?? id;
    const cycles = new Map<string, readonly string[] | null>();
    return {
      nodes: data.nodes,
      sortedNodes: [...data.nodes].sort((a, b) => collator.compare(a.name, b.name) || (a.id < b.id ? -1 : 1)),
      sortedEdges: [...edges].sort((a, b) => collator.compare(name(a.from), name(b.from)) || collator.compare(name(a.to), name(b.to))),
      byId,
      name,
      edges,
      depsOf: group(edges, 'from'),
      dependentsOf: group(edges, 'to'),
      cycleOf: (edge: DepEdge) => {
        const key = edgeKey(edge);
        if (!cycles.has(key)) cycles.set(key, wouldCreateCycle(edges, edge));
        return cycles.get(key) ?? null;
      },
      layout: layoutGraph(data.nodes, edges),
      failed,
      roots: new Set(rootCauses(edges, failed).roots),
    };
  }, [raw, locale, hidden]);
}

// ---- the map -------------------------------------------------------------------------------------------------------------------

function DependencyMap({ model, selected, active, onSelect, onActive, failureEdges }: {
  model: Model;
  selected: string | null;
  active: string | null;
  onSelect: (id: string) => void;
  onActive: (id: string) => void;
  failureEdges: ReadonlySet<string>;
}) {
  const t = messages.useT();
  const marker = useId();
  const refs = useRef(new Map<string, SVGGElement>());
  const { layout } = model;
  // the active box may be gone (a refreshed graph): the first one takes the tab stop then
  const stop = active !== null && layout.placed.has(active) ? active : (layout.rows[0]?.[0] ?? null);
  const labelOf = (n: GraphNode): string => {
    if (n.hidden) return n.name;
    const deps = (model.depsOf.get(n.id) ?? []).map((e) => model.name(e.to));
    const by = (model.dependentsOf.get(n.id) ?? []).map((e) => model.name(e.from));
    return t('nodeLabel', { name: n.name, state: stateText(t, n.state), deps: deps.length === 0 ? t('nodeNone') : deps.join(', '), dependents: by.length === 0 ? t('nodeNone') : by.join(', ') });
  };
  const onKey = (e: KeyboardEvent<SVGGElement>, id: string): void => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onSelect(id);
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Home' || e.key === 'End') {
      const next = neighbour(layout, id, e.key);
      e.preventDefault();
      if (next !== null) {
        onActive(next);
        refs.current.get(next)?.focus();
      }
    }
  };
  return (
    <div className="graph-scroll">
      <svg className="graph-svg" width={layout.width} height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`} role="group" aria-label={t('mapLabel')}>
        <defs>
          <marker id={`${marker}-n`} className="graph-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L8,4 L0,8 z" /></marker>
          <marker id={`${marker}-f`} className="graph-arrow graph-arrow-failure" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L8,4 L0,8 z" /></marker>
        </defs>
        {model.edges.map((e) => {
          const a = layout.placed.get(e.from);
          const b = layout.placed.get(e.to);
          if (a === undefined || b === undefined) return null;
          const failure = failureEdges.has(edgeKey(e));
          const cls = failure ? 'graph-edge-failure' : e.source === 'traffic' && !e.confirmed ? 'graph-edge-traffic' : 'graph-edge-solid';
          return <path key={edgeKey(e)} className={`graph-edge ${cls}`} d={edgePath(a, b)} markerEnd={`url(#${marker}-${failure ? 'f' : 'n'})`} aria-hidden="true" />;
        })}
        {[...layout.placed.values()].map((p) => {
          const n = model.byId.get(p.id);
          if (n === undefined) return null;
          const cls = ['graph-node', n.state === 'critical' ? 'graph-node-critical' : n.state === 'warning' ? 'graph-node-warning' : '', selected === n.id ? 'graph-node-selected' : ''].join(' ').trim();
          return (
            <g
              key={n.id}
              ref={(el) => { if (el === null) refs.current.delete(n.id); else refs.current.set(n.id, el); }}
              className={cls}
              transform={`translate(${p.x - NODE_W / 2},${p.y - NODE_H / 2})`}
              role="button"
              tabIndex={stop === n.id ? 0 : -1}
              aria-pressed={selected === n.id}
              aria-label={labelOf(n)}
              onClick={() => { onActive(n.id); onSelect(n.id); }}
              onFocus={() => { onActive(n.id); }}
              onKeyDown={(e) => { onKey(e, n.id); }}
            >
              <title>{n.name}</title>
              <rect className="graph-node-box" width={NODE_W} height={NODE_H} rx={8} />
              <text className="graph-node-text" x={12} y={NODE_H / 2} dominantBaseline="central" aria-hidden="true">{shortName(n.name)}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function Legend() {
  const t = messages.useT();
  return (
    <ul className="graph-legend">
      <li><span className="graph-swatch graph-swatch-solid" aria-hidden="true" />{t('legendManual')}</li>
      <li><span className="graph-swatch graph-swatch-dashed" aria-hidden="true" />{t('legendTraffic')}</li>
      <li><span className="graph-swatch graph-swatch-failure" aria-hidden="true" />{t('legendFailure')}</li>
    </ul>
  );
}

// ---- the selected service ---------------------------------------------------------------------------------------------------------

function Detail({ model, id, canEdit, onConfirm, confirming }: { model: Model; id: string | null; canEdit: boolean; onConfirm: (e: DepEdge) => void; confirming: boolean }) {
  const t = messages.useT();
  const node = id === null ? undefined : model.byId.get(id);
  const view = useMemo(() => {
    if (id === null || node === undefined) return null;
    return {
      dependents: transitiveDependents(model.edges, id),
      unconfirmed: unconfirmedDependents(model.edges, id),
      path: failurePath(model.edges, model.failed, id),
      deps: model.depsOf.get(id) ?? [],
    };
  }, [model, id, node]);
  if (node === undefined || view === null) return <aside className="graph-detail" aria-label={t('selected')}><p className="graph-note dz-text-muted">{t('selectHint')}</p></aside>;
  if (node.hidden) return <aside className="graph-detail" aria-label={t('selected')}><h2 className="graph-h2">{node.name}</h2></aside>;
  const how = (d: { how: string; through: string | null }): string =>
    d.how === 'manual' ? t('howManual') : d.how === 'traffic' ? t('howTraffic') : t('howVia', { name: model.name(d.through ?? '') });
  return (
    <aside className="graph-detail" aria-label={t('selected')}>
      <span className="graph-kicker">{t('selected')}</span>
      <h2 className="graph-h2"><StatusDot status={dotOf(node.state)} label={stateText(t, node.state)} /> {node.name}</h2>
      <p className="graph-note dz-text-muted">{stateText(t, node.state)}{model.roots.has(node.id) ? ` · ${t('rootCause')}` : ''}</p>
      {view.path !== null && view.path.length > 1 && <p className="graph-note"><strong>{t('failurePath')}.</strong> {t('failurePathText', { path: view.path.map(model.name).join(' → ') })}</p>}
      <p className="graph-note">{view.dependents.length === 0 ? t('impactNone') : t('impact', { count: view.dependents.length })}</p>
      {view.dependents.length > 0 && (
        <section aria-labelledby="graph-dependents-h">
          <h3 id="graph-dependents-h" className="graph-h3">{t('dependents')}</h3>
          <ul className="graph-rows">
            {view.dependents.map((d) => <li key={d.id}><span>{model.name(d.id)}</span><span className="dz-text-muted">{how(d)}</span></li>)}
          </ul>
        </section>
      )}
      {view.unconfirmed.length > 0 && (
        <section aria-labelledby="graph-unconfirmed-h">
          <h3 id="graph-unconfirmed-h" className="graph-h3">{t('unconfirmedDependents')}</h3>
          <p className="graph-note dz-text-muted">{t('unconfirmedNote')}</p>
          <ul className="graph-rows">
            {view.unconfirmed.map((d) => <li key={d.id}><span>{model.name(d.id)}</span><span className="dz-text-muted">{how(d)}</span></li>)}
          </ul>
        </section>
      )}
      <section aria-labelledby="graph-deps-h">
        <h3 id="graph-deps-h" className="graph-h3">{t('dependsOn')}</h3>
        {view.deps.length === 0 ? <p className="graph-note dz-text-muted">{t('noDeps')}</p> : (
          <ul className="graph-rows">
            {view.deps.map((e) => (
              <li key={edgeKey(e)}>
                <span>{model.name(e.to)}</span>
                <EdgeState edge={e} model={model} canEdit={canEdit} confirming={confirming} onConfirm={onConfirm} compact />
              </li>
            ))}
          </ul>
        )}
      </section>
    </aside>
  );
}

/** The state of one link and, for an unconfirmed traffic link, the way to confirm it (refused where it would close a cycle). */
function EdgeState({ edge, model, canEdit, confirming, onConfirm, compact = false }: { edge: DepEdge; model: Model; canEdit: boolean; confirming: boolean; onConfirm: (e: DepEdge) => void; compact?: boolean }) {
  const t = messages.useT();
  canEdit = canEdit && !model.byId.get(edge.from)?.hidden && !model.byId.get(edge.to)?.hidden;
  const pending = edge.source === 'traffic' && !edge.confirmed;
  const cycle = pending && canEdit ? model.cycleOf(edge) : null;
  const source = <span className="dz-text-muted">{edge.source === 'manual' ? t('sourceManual') : t('sourceTraffic')}</span>;
  if (!pending) return <span className="graph-edge-state">{source}{!compact && <span className="dz-text-muted"> · {t('edgeConfirmed')}</span>}</span>;
  return (
    <span className="graph-edge-state">
      {source}
      <Tag variant="outline">{t('edgeUnconfirmed')}</Tag>
      {canEdit && cycle === null && (
        <Button variant="secondary" disabled={confirming} aria-label={t('confirmFor', { from: model.name(edge.from), to: model.name(edge.to) })} onClick={() => { onConfirm(edge); }}>{t('confirm')}</Button>
      )}
      {canEdit && cycle !== null && <span className="graph-note">{t('confirmCycle', { path: cycle.map(model.name).join(' → ') })}</span>}
    </span>
  );
}

// ---- the list alternative ---------------------------------------------------------------------------------------------------------

function MoreButton({ shown, total, onMore }: { shown: number; total: number; onMore: () => void }) {
  const t = messages.useT();
  return <div className="graph-more"><span className="dz-text-muted">{t('shownOf', { shown, total })}</span><Button variant="secondary" onClick={onMore}>{t('showMore')}</Button></div>;
}

function Lists({ model, selected, onSelect, canEdit, onConfirm, confirming }: { model: Model; selected: string | null; onSelect: (id: string) => void; canEdit: boolean; onConfirm: (e: DepEdge) => void; confirming: boolean }) {
  const t = messages.useT();
  const [nodeRows, setNodeRows] = useState(PAGE_ROWS);
  const [edgeRows, setEdgeRows] = useState(PAGE_ROWS);
  const nodes = model.sortedNodes;
  const edges = model.sortedEdges;
  return (
    <section className="graph-lists" aria-labelledby="graph-list-h">
      <h2 id="graph-list-h" className="graph-h2">{t('listTitle')}</h2>
      <div className="graph-scroll" role="region" aria-label={t('nodesTitle')} tabIndex={0}>
        <Table className="graph-table" caption={t('nodesTitle')}>
          <thead><tr><Th>{t('colService')}</Th><Th>{t('colState')}</Th><Th>{t('colDepends')}</Th></tr></thead>
          <tbody>
            {nodes.slice(0, nodeRows).map((n) => {
              const deps = (model.depsOf.get(n.id) ?? []).map((e) => model.name(e.to));
              return (
                <tr key={n.id}>
                  <Td><Button variant="ghost" aria-pressed={selected === n.id} aria-label={t('selectFor', { name: n.name })} onClick={() => { onSelect(n.id); }}>{n.name}</Button></Td>
                  <Td>{n.hidden ? null : <span className="graph-state"><StatusDot status={dotOf(n.state)} label={stateText(t, n.state)} /> <span className={n.state === 'critical' ? '' : 'dz-text-muted'}>{stateText(t, n.state)}</span></span>}</Td>
                  <Td className="dz-text-muted">{deps.length === 0 ? t('nodeNone') : deps.join(', ')}</Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      </div>
      {nodes.length > nodeRows && <MoreButton shown={nodeRows} total={nodes.length} onMore={() => { setNodeRows(nodeRows + PAGE_ROWS); }} />}
      <div className="graph-scroll" role="region" aria-label={t('edgesTitle')} tabIndex={0}>
        <Table className="graph-table" caption={t('listCaption')}>
          <thead><tr><Th>{t('colService')}</Th><Th>{t('colDepends')}</Th><Th>{t('colEdgeState')}</Th></tr></thead>
          <tbody>
            {edges.slice(0, edgeRows).map((e) => (
              <tr key={edgeKey(e)}>
                <Td>{model.name(e.from)}</Td>
                <Td>{model.name(e.to)}</Td>
                <Td><EdgeState edge={e} model={model} canEdit={canEdit} confirming={confirming} onConfirm={onConfirm} /></Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
      {edges.length > edgeRows && <MoreButton shown={edgeRows} total={edges.length} onMore={() => { setEdgeRows(edgeRows + PAGE_ROWS); }} />}
    </section>
  );
}

// ---- the page ---------------------------------------------------------------------------------------------------------------------

function GraphBody({ source, envId, data }: { source: GraphSource; envId: string; data: GraphData }) {
  const t = messages.useT();
  const model = useModel(data);
  const actor = useActor();
  const canEdit = canEditDependencies(actor, envId);
  const client = useQueryClient();
  const scope = useCompanyScope();
  const [selected, setSelected] = useState<string | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const confirm = useMutation({
    mutationFn: (e: DepEdge) => source.confirmEdge(e.from, e.to),
    // after an unknown outcome the stored graph is what counts
    onSettled: () => client.invalidateQueries({ queryKey: queryKey(scope, 'services', 'graph') }),
  });
  const failureEdges = useMemo(() => {
    const path = selected === null ? null : failurePath(model.edges, model.failed, selected);
    const keys = new Set<string>();
    if (path !== null) for (let i = 0; i + 1 < path.length; i++) keys.add(edgeKey({ from: path[i] as string, to: path[i + 1] as string }));
    return keys;
  }, [model, selected]);
  const onConfirm = (e: DepEdge): void => {
    setNotice('');
    confirm.mutateAsync(e).then(() => { setNotice(t('confirmDone', { from: model.name(e.from), to: model.name(e.to) })); }, () => undefined);
  };
  const unconfirmed = model.edges.filter((e) => e.source === 'traffic' && !e.confirmed).length;
  const error = confirm.error;
  const errorTexts = { failed: isApiError(error, 'dependency_cycle') ? t('actionCycle') : t('actionFailed'), forbidden: t('actionForbidden'), maybe: t('maybeApplied') };

  if (data.nodes.length === 0) return <EmptyState icon={<Graph size={30} />} title={t('emptyTitle')} description={t('emptyText')} />;
  return (
    <>
      <p className="graph-meta dz-text-muted">
        {t('count', { count: data.nodes.length })} · {t('edgeCount', { count: model.edges.length })}{unconfirmed > 0 ? ` · ${t('unconfirmedCount', { count: unconfirmed })}` : ''}
      </p>
      <p role="status" className="graph-notice">{notice}</p>
      <ActionError error={error} texts={errorTexts} />
      <div className="graph-layout">
        <div className="graph-map">
          {model.layout.drawable ? (
            <>
              <p className="graph-note dz-text-muted">{t('mapHelp')}</p>
              <DependencyMap model={model} selected={selected} active={active} onSelect={setSelected} onActive={setActive} failureEdges={failureEdges} />
              <Legend />
              {model.layout.cyclic.length > 0 && <p className="graph-note dz-text-muted">{t('cyclicNote', { names: model.layout.cyclic.map(model.name).join(', ') })}</p>}
            </>
          ) : (
            <div className="graph-toobig" role="status">
              <strong>{t('tooBigTitle')}</strong>
              <span className="dz-text-muted">{t('tooBigText', { nodes: data.nodes.length, max: MAX_DRAWN_NODES })}</span>
            </div>
          )}
        </div>
        <Detail model={model} id={selected} canEdit={canEdit} onConfirm={onConfirm} confirming={confirm.isPending} />
      </div>
      <Lists model={model} selected={selected} onSelect={(id) => { setSelected(id); setActive(id); }} canEdit={canEdit} onConfirm={onConfirm} confirming={confirm.isPending} />
    </>
  );
}

export function GraphView({ source }: { source: GraphSource }) {
  const t = messages.useT();
  const { company } = useSession();
  const environments = company?.environments ?? [];
  const [chosen, setChosen] = useState<string | null>(null);
  const envId = chosen !== null && environments.some((e) => e.id === chosen) ? chosen : (environments[0]?.id ?? '');
  const scope = useCompanyScope();
  const query = useQuery({
    queryKey: queryKey(scope, 'services', 'graph', envId),
    queryFn: ({ signal }) => source.load(envId, signal),
    enabled: envId !== '',
  });
  return (
    <div className="graph-page">
      <header className="graph-head">
        <h1 className="graph-h1">{t('title')}</h1>
        {environments.length > 1 && (
          <div className="graph-env">
            <Field label={t('fieldEnv')}>
              {(control) => (
                <Select {...control} value={envId} onChange={(e) => { setChosen(e.target.value); }}>
                  {environments.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
                </Select>
              )}
            </Field>
          </div>
        )}
      </header>
      {envId === '' ? (
        <EmptyState icon={<Graph size={30} />} title={t('noEnvsTitle')} description={t('noEnvsText')} />
      ) : (
        <QueryState query={query} texts={listQueryTexts(t)}>
          {query.data !== undefined && <GraphBody key={envId} source={source} envId={envId} data={query.data} />}
        </QueryState>
      )}
    </div>
  );
}

export default function GraphPage() {
  const source = useGraphSource();
  return source === null ? null : <GraphView source={source} />;
}
