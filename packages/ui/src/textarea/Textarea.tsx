import type { Ref, TextareaHTMLAttributes } from 'react';
import { cx } from '../internal/cx';
import '../input/input.css';

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  invalid?: boolean;
  ref?: Ref<HTMLTextAreaElement>;
}

export function Textarea({ invalid = false, className, ...rest }: TextareaProps) {
  return <textarea {...rest} aria-invalid={invalid ? true : rest['aria-invalid']} className={cx('dz-input', className)} />;
}
