import { Component, type ReactNode } from 'react';

// If a screen fails to render, the person gets a plain message and a way back instead of a
// blank page. The draft order and any placed order are on the server, so a reload shows them.

export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="mx-auto flex h-full max-w-[440px] flex-col justify-center gap-4 px-4">
        <h1 className="font-display text-display font-semibold">Something went wrong on this page.</h1>
        <p className="text-body text-ink-2">
          Your draft order and any order you placed are saved on the server. Reload to see them.
        </p>
        <button type="button" className="btn btn-primary self-start" onClick={() => window.location.reload()}>
          Reload
        </button>
      </main>
    );
  }
}
