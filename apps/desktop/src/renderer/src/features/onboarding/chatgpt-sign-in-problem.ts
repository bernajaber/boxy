/** Only replace known browser sign-in failures; keep account and model errors intact. */
export function chatGptSignInProblem(
  error: string | null,
): {title: string; description: string} | null {
  if (!error) return null;

  if (error.includes('ChatGPT sign-in timed out.')) {
    return {
      title: 'ChatGPT sign-in timed out',
      description:
        'Boxy stopped waiting after 10 minutes. Try again and finish signing in through your browser.',
    };
  }

  if (error.includes('ChatGPT sign-in was canceled.')) {
    return {
      title: 'ChatGPT sign-in was canceled',
      description:
        'To connect your ChatGPT plan, try again and finish signing in through your browser.',
    };
  }

  if (error.includes('Could not open browser for ChatGPT sign-in:')) {
    return {
      title: 'Boxy couldn’t open your browser',
      description: 'Check that you have a default browser set, then try again.',
    };
  }

  return null;
}
