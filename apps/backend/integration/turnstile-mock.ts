const originalFetch = globalThis.fetch;

export function installTurnstileMock() {
  globalThis.fetch = async (input, init) => {
    if (String(input) === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      return Response.json({
        success: true,
        action: 'login',
        hostname: new URL(process.env['ADMIN_ORIGIN'] ?? 'http://localhost:18432').hostname,
      });
    }
    return originalFetch(input, init);
  };
}
