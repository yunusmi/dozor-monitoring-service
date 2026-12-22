import { Button } from '@dozor/ui/button';
import { Dialog, DialogText } from '@dozor/ui/dialog';
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { messages } from './messages';

/**
 * Q-124 (T-402): a service with `managed_by = "terraform"` is managed by the Terraform provider, and the provider writes its
 * configuration back on the next apply. The API keeps the mark a plain marker and refuses nothing, so neither does the panel: it says
 * so and asks once before an edit is saved. Only the exact value of the contract (`ManagedBy`) counts; the client schema reads the
 * field as any string, and a value of another tool is not called Terraform.
 *
 * A check has no mark of its own (contract `Check`): a check counts as managed when its service is, since the panel cannot tell a
 * `dozor_check` of the configuration from a check made by hand under the same service.
 */
export function isTerraform(managedBy: string | null | undefined): boolean {
  return managedBy === 'terraform';
}

/** What the note is about: the service (S3), a saved check of it (K1), a new check of it (S4, G1). */
export type TerraformSubject = 'service' | 'check' | 'newCheck';

const NOTE_KEY = { service: 'terraformNoteService', check: 'terraformNoteCheck', newCheck: 'terraformNoteNewCheck' } as const;

export interface TerraformNoteProps {
  subject: TerraformSubject;
  /** The quiet text class of the screen it sits on (default: the one of the services screens). */
  className?: string;
}

/** The "managed by Terraform" note. Grey and quiet: nothing is wrong, the person only has to know. */
export function TerraformNote({ subject, className = 'svc-quiet' }: TerraformNoteProps) {
  const t = messages.useT();
  return <p role="note" className={className}>{t(NOTE_KEY[subject])}</p>;
}

interface ConfirmProps {
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * The confirmation before an edit of a Terraform-managed object is saved. An alertdialog like the delete confirmations (T-389): the
 * focus starts on "Cancel", the safe choice; "Save anyway" goes on with the save. It is a question, never a refusal.
 */
export function TerraformConfirm({ onConfirm, onCancel }: ConfirmProps) {
  const t = messages.useT();
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open
      role="alertdialog"
      initialFocus={cancel}
      onClose={onCancel}
      title={t('terraformConfirmTitle')}
      actions={
        <>
          <Button ref={cancel} variant="ghost" onClick={onCancel}>{t('cancel')}</Button>
          <Button variant="primary" onClick={onConfirm}>{t('terraformConfirmSubmit')}</Button>
        </>
      }
    >
      <DialogText>{t('terraformConfirmText')}</DialogText>
    </Dialog>
  );
}

export interface TerraformGuard {
  /**
   * Runs `save` now when the object is not managed by Terraform or the person has already agreed in this form; otherwise asks first and
   * runs it only after "Save anyway". Cancel runs nothing.
   */
  guard: (save: () => void) => void;
  /** The confirmation while it is asked, else null: render it next to the form. */
  dialog: ReactNode;
}

/**
 * Asks once per form (per mount): after "Save anyway" a repeat of the save in the same form (a retry after an unknown outcome, a fix
 * after a refusal) is not asked again, since the person has already agreed that Terraform may overwrite their edit of this object.
 */
export function useTerraformGuard(managed: boolean): TerraformGuard {
  const [asking, setAsking] = useState(false);
  const agreed = useRef(false);
  const pending = useRef<(() => void) | null>(null);

  const guard = useCallback((save: () => void): void => {
    if (!managed || agreed.current) {
      save();
      return;
    }
    pending.current = save;
    setAsking(true);
  }, [managed]);

  const confirm = (): void => {
    const save = pending.current;
    pending.current = null;
    agreed.current = true;
    setAsking(false);
    save?.();
  };
  const cancel = (): void => {
    pending.current = null;
    setAsking(false);
  };

  return { guard, dialog: asking ? <TerraformConfirm onConfirm={confirm} onCancel={cancel} /> : null };
}
