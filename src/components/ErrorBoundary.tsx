// ---------------------------------------------------------------------------
// Top-level error boundary.
//
// React's error boundaries catch exceptions thrown while rendering, in
// lifecycle methods and in constructors. They DO NOT catch exceptions thrown
// in event handlers, nor async/Promise rejections, so also add global `error`
// and `unhandledrejection` listeners to your app if you report errors.
//
// The fallback shows a recovery action ("Reload"), never the error itself.
// The error is logged with console.error, where a monitoring tool can
// capture it.
//
// i18n note: place ErrorBoundary OUTSIDE IntlProvider, so that a failure
// inside react-intl itself still shows a readable message. Its copy is
// fixed English for the same reason.
// ---------------------------------------------------------------------------

import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { Box, Button, Container, Stack, Typography } from '@mui/material';

export interface ErrorBoundaryProps {
  readonly children: ReactNode;
  /**
   * Support contact shown in the fallback's recovery copy. Injected by the host
   * app (this boundary intentionally renders OUTSIDE every other provider, so it
   * can't read brand from a context — hence a plain prop).
   */
  readonly supportEmail: string;
}

interface ErrorBoundaryState {
  readonly hasError: boolean;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(_error: Error): ErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    // Single sink for render-phase errors: monitoring tools hook into
    // console.error. The message is deliberately NOT rendered — users should
    // not see internal details.
    console.error('Render error', error, info.componentStack);
  }

  private readonly handleReload = (): void => {
    window.location.reload();
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }
    return (
      <Container maxWidth="sm" sx={{ py: 8 }}>
        <Stack spacing={3} alignItems="flex-start">
          <Typography variant="h4" component="h1">
            Something went wrong.
          </Typography>
          <Typography variant="body1" color="text.secondary">
            An unexpected error occurred. Please reload the page. If the problem continues, contact{' '}
            {this.props.supportEmail}.
          </Typography>
          <Box>
            <Button variant="contained" onClick={this.handleReload}>
              Reload
            </Button>
          </Box>
        </Stack>
      </Container>
    );
  }
}
