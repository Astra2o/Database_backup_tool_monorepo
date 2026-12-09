import React from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";

interface State {
  error: Error | null;
}

interface Props {
  children: React.ReactNode;
}

/**
 * App-wide error boundary. Catches a render-time crash anywhere
 * downstream and shows a recoverable error card instead of a blank
 * window. Logs the failure to the console for debugging via Wails dev.
 */
export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    // eslint-disable-next-line no-console
    console.error("ErrorBoundary caught:", error, info);
  }

  private reset = () => this.setState({ error: null });

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="grid min-h-[60vh] place-items-center p-6">
        <div className="w-full max-w-lg rounded-xl border border-destructive/40 bg-card p-6 shadow-xl">
          <div className="mb-3 flex items-center gap-2 text-destructive">
            <AlertTriangle className="h-5 w-5" />
            <h3 className="text-base font-semibold">Something went wrong</h3>
          </div>
          <p className="text-sm text-muted-foreground">
            {error.message || "An unexpected UI error occurred."}
          </p>
          {error.stack && (
            <pre className="mt-3 max-h-48 overflow-auto rounded-md bg-muted/40 p-3 text-xs leading-snug">
              {error.stack}
            </pre>
          )}
          <div className="mt-4 flex justify-end">
            <Button onClick={this.reset} variant="secondary">
              <RotateCcw className="h-4 w-4" /> Try again
            </Button>
          </div>
        </div>
      </div>
    );
  }
}
