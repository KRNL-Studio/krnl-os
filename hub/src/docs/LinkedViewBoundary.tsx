import { Component, type ReactNode } from 'react';
import { ConvexError } from 'convex/values';
import { Button } from '@/components/ui/button';

export class LinkedViewBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state: { error: string | null } = { error: null };
  static getDerivedStateFromError(error: unknown) {
    const code =
      error instanceof ConvexError && error.data && typeof error.data === 'object' && 'code' in error.data
        ? error.data.code
        : undefined;
    return {
      error: ['forbidden', 'not_found', 'unauthenticated'].includes(String(code))
        ? 'No access'
        : 'This database view could not load.',
    };
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div contentEditable={false} className="db-linked-placeholder">
        <p>{this.state.error}</p>
        <Button size="sm" variant="ghost" onClick={() => this.setState({ error: null })}>
          Try again
        </Button>
      </div>
    );
  }
}
