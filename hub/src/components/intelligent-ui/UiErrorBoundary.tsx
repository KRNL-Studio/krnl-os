import { Component, type ErrorInfo, type ReactNode } from 'react';
import { FileWarning } from 'lucide-react';
import { Card } from '@/components/ui/card';

type Props = {
  /** When this changes (a new spec, say) the boundary tries again. */
  resetKey: unknown;
  /** What failed, in words: "page" or "block". */
  what: 'page' | 'block';
  children: ReactNode;
};
type State = { failed: boolean; key: unknown };

/**
 * The last line of defence for a page or an embedded block: whatever a spec from an agent or from storage
 * does to the renderer, it ends in a calm card, never a blank app.
 */
export class UiErrorBoundary extends Component<Props, State> {
  state: State = { failed: false, key: this.props.resetKey };

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey === state.key ? null : { failed: false, key: props.resetKey };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(`Intelligent UI ${this.props.what} failed to render`, error, info.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <Card data-ui-crashed={this.props.what} className="flex flex-col gap-2 p-4">
        <div className="flex items-center gap-2">
          <FileWarning className="size-4 text-muted-foreground" aria-hidden />
          <h2 className="text-sm font-medium">This {this.props.what} could not be shown</h2>
        </div>
        <p className="text-sm text-muted-foreground">Something in it stopped it from drawing. Ask the agent that made it to check it.</p>
      </Card>
    );
  }
}
