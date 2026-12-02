import { Component, type ReactNode } from 'react';
import { reportError } from './report';

interface Props {
  /** What to show instead of `children` once they threw. */
  fallback: ReactNode;
  children: ReactNode;
  /** A change of this value gives the children another chance (a new route, a retry). */
  resetKey?: unknown;
}

/** One part of the UI failing (a feature's badge, the on-call block, the live connection) must not take the whole panel down. */
export class Boundary extends Component<Props, { failed: boolean; resetKey: unknown }> {
  override state = { failed: false, resetKey: this.props.resetKey };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: Props, state: { failed: boolean; resetKey: unknown }): { failed: boolean; resetKey: unknown } | null {
    return Object.is(props.resetKey, state.resetKey) ? null : { failed: false, resetKey: props.resetKey };
  }

  override componentDidCatch(error: unknown): void {
    reportError(error);
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
