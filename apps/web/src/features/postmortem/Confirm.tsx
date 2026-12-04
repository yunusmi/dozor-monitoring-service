import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog, DialogText } from '@dozor/ui/dialog';
import { useRef } from 'react';

export interface ConfirmProps {
  readonly title: string;
  readonly text: string;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
  readonly busy: boolean;
  readonly failure: string | null;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}

/** A confirmation: the focus starts on Cancel, so Enter never confirms by accident. */
export function Confirm({ title, text, confirmLabel, cancelLabel, busy, failure, onConfirm, onClose }: ConfirmProps) {
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open
      role="alertdialog"
      onClose={onClose}
      initialFocus={cancel}
      title={title}
      actions={
        <>
          <Button ref={cancel} variant="ghost" onClick={onClose}>{cancelLabel}</Button>
          <Button variant="primary" loading={busy} onClick={onConfirm}>{confirmLabel}</Button>
        </>
      }
    >
      <div className="pm-dialog">
        <DialogText>{text}</DialogText>
        {failure !== null && <Banner tone="problem" announce="assertive" title={failure} />}
      </div>
    </Dialog>
  );
}
