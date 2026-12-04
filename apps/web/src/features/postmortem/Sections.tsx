import { Button } from '@dozor/ui/button';
import { Checkbox } from '@dozor/ui/checkbox';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { Tag } from '@dozor/ui/tag';
import { Textarea } from '@dozor/ui/textarea';
import { CheckSquare } from '@phosphor-icons/react/dist/ssr/CheckSquare';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Sparkle } from '@phosphor-icons/react/dist/ssr/Sparkle';
import { Square } from '@phosphor-icons/react/dist/ssr/Square';
import { X } from '@phosphor-icons/react/dist/ssr/X';
import { Prose } from './markdown';
import { messages } from './messages';
import { SECTION_LABEL } from './present';
import { SECTION_KEYS, SECTION_LIMIT, TASK_LIMIT, TASK_TITLE_LIMIT, type Person, type SectionKey, type Sections } from './source';

export interface TaskDraft {
  /** Stable key of a row in the editor (the list can be reordered by removal). */
  readonly key: number;
  readonly title: string;
  readonly ownerId: string | null;
  readonly done: boolean;
}

export function SectionsView({ sections }: { sections: Sections }) {
  const t = messages.useT();
  return (
    <>
      {SECTION_KEYS.map((key) => {
        const text = sections[key];
        // an empty section stays quiet; the first three of the mockup are always there, the others only when filled
        if (text.trim() === '' && (key === 'impact' || key === 'resolution')) return null;
        return (
          <section key={key} className="pm-section" aria-labelledby={`pm-s-${key}`}>
            <div className="pm-section-head">
              <h2 id={`pm-s-${key}`} className="pm-h2">{t(SECTION_LABEL[key])}</h2>
            </div>
            {text.trim() === '' ? <p className="pm-quiet">{t('sectionEmpty')}</p> : <Prose text={text} />}
          </section>
        );
      })}
    </>
  );
}

/** `ai`: the text came from the AI draft and nothing was edited yet; the filled sections carry the mark. */
export function SectionsEdit({ sections, onChange, disabled, ai }: { sections: Sections; onChange: (key: SectionKey, value: string) => void; disabled: boolean; ai: boolean }) {
  const t = messages.useT();
  return (
    <>
      <p className="pm-quiet">{t('hintMarkdown')}</p>
      {SECTION_KEYS.map((key) => (
        <Field key={key} className="pm-field" label={<>{t(SECTION_LABEL[key])}{ai && sections[key].trim() !== '' && <span className="pm-ai"><Sparkle size={12} aria-hidden="true" />{t('aiMark')}</span>}</>} hint={t('counter', { count: sections[key].length, max: SECTION_LIMIT })}>
          {(c) => <Textarea {...c} rows={5} maxLength={SECTION_LIMIT} disabled={disabled} value={sections[key]} onChange={(e) => { onChange(key, e.target.value); }} />}
        </Field>
      ))}
    </>
  );
}

export interface TasksViewProps {
  readonly tasks: readonly { title: string; ownerId: string | null; done: boolean }[];
  readonly ownerName: (id: string | null) => string;
  readonly canToggle: boolean;
  readonly busy: boolean;
  readonly onToggle: (index: number) => void;
}

export function TasksView({ tasks, ownerName, canToggle, busy, onToggle }: TasksViewProps) {
  const t = messages.useT();
  return (
    <section className="pm-section" aria-labelledby="pm-tasks-h">
      <h2 id="pm-tasks-h" className="pm-h2">{t('tasksTitle')}</h2>
      {tasks.length === 0 ? (
        <p className="pm-quiet">{t('tasksEmpty')}</p>
      ) : (
        <ul className="pm-tasks">
          {tasks.map((task, i) => (
            <li key={i} className="pm-task">
              {canToggle ? (
                <Checkbox label={<span className={task.done ? 'pm-task-done' : undefined}>{task.title}</span>} checked={task.done} disabled={busy} onChange={() => { onToggle(i); }} />
              ) : (
                <span className="pm-task-static">
                  {task.done ? <CheckSquare size={18} weight="fill" aria-hidden="true" /> : <Square size={18} aria-hidden="true" />}
                  <span className="dz-sr-only">{task.done ? t('taskDone') : t('taskOpen')}</span>
                  <span className={task.done ? 'pm-task-done' : undefined}>{task.title}</span>
                </span>
              )}
              <span className="pm-task-owner">{ownerName(task.ownerId)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export interface TasksEditProps {
  readonly tasks: readonly TaskDraft[];
  readonly people: readonly Person[];
  readonly ownerName: (id: string | null) => string;
  readonly showErrors: boolean;
  readonly disabled: boolean;
  readonly onChange: (tasks: readonly TaskDraft[]) => void;
  readonly nextKey: () => number;
}

export function TasksEdit({ tasks, people, ownerName, showErrors, disabled, onChange, nextKey }: TasksEditProps) {
  const t = messages.useT();
  const patch = (key: number, change: Partial<TaskDraft>): void => { onChange(tasks.map((x) => (x.key === key ? { ...x, ...change } : x))); };
  const atLimit = tasks.length >= TASK_LIMIT;
  return (
    <section className="pm-section" aria-labelledby="pm-tasks-h">
      <h2 id="pm-tasks-h" className="pm-h2">{t('tasksTitle')}</h2>
      <ul className="pm-tasks pm-tasks-edit">
        {tasks.map((task, i) => {
          const known = task.ownerId === null || people.some((p) => p.id === task.ownerId);
          return (
            <li key={task.key} className="pm-task-edit">
              <Field className="pm-task-title" label={<span className="dz-sr-only">{t('taskTitleLabel', { n: i + 1 })}</span>} error={showErrors && task.title.trim() === '' ? t('taskTitleRequired') : undefined}>
                {(c) => <Input {...c} maxLength={TASK_TITLE_LIMIT} disabled={disabled} value={task.title} onChange={(e) => { patch(task.key, { title: e.target.value }); }} />}
              </Field>
              <Field className="pm-task-who" label={<span className="dz-sr-only">{t('taskOwnerLabel', { n: i + 1 })}</span>}>
                {(c) => (
                  <Select {...c} disabled={disabled} value={task.ownerId ?? ''} onChange={(e) => { patch(task.key, { ownerId: e.target.value === '' ? null : e.target.value }); }}>
                    <option value="">{t('ownerNone')}</option>
                    {!known && <option value={task.ownerId ?? ''}>{ownerName(task.ownerId)}</option>}
                    {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </Select>
                )}
              </Field>
              <Button variant="ghost" icon={<X size={16} aria-hidden="true" />} disabled={disabled} aria-label={t('taskRemove', { n: i + 1 })} onClick={() => { onChange(tasks.filter((x) => x.key !== task.key)); }} />
            </li>
          );
        })}
      </ul>
      {atLimit && <p className="pm-quiet">{t('taskLimit', { max: TASK_LIMIT })}</p>}
      <div>
        <Button variant="ghost" icon={<Plus size={16} aria-hidden="true" />} disabled={disabled || atLimit} onClick={() => { onChange([...tasks, { key: nextKey(), title: '', ownerId: null, done: false }]); }}>{t('taskAdd')}</Button>
      </div>
    </section>
  );
}

export function StatusTag({ label, status }: { label: string; status: string }) {
  return <Tag variant={status === 'published' ? 'outline' : 'neutral'}>{label}</Tag>;
}
